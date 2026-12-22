// @test-kind observation: hosted Power Pages captures (2026-12-22, each output recorded at least twice with equal results, signed-in contact, enhanced data model): raw page bodies of one web template without header and footer that prints, assigns, filters, splits, loops over, captures and compares request values, with Site/EnableDefaultHtmlEncoding unset and set to false; restated on an invented site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const PAGE = { id: '00000000-0000-4000-8000-000000000001', url: '/orders/', metadata: {} };
const SENT = `"<&'|tail`;
const ONCE = '&quot;&lt;&amp;&#39;';
const TWICE = '&amp;quot;&amp;lt;&amp;amp;&amp;#39;';
const PREPARE = "{% assign a = request.params['q'] %}{% assign p = a | split: '|' %}";

function site({ encoding, observed, options = {} } = {}) {
  const portal = {
    templates: {},
    snippets: {},
    settings: encoding === undefined ? {} : { 'Site/EnableDefaultHtmlEncoding': encoding },
    pages: [],
    webFiles: [],
    records: [],
    website: {},
    weblinks: {},
    sitemarkers: {},
    pageTemplates: [],
    ...options.portal,
  };
  const renderer = createPortalRenderer(portal, { observed: observed ?? {}, ...options });
  return (source, query = { q: SENT, w: 'a&b' }) =>
    renderer.renderString(source, renderer.contextForPage(PAGE, `/orders/?${encoded(query)}`));
}
const encoded = (query) =>
  Object.entries(query)
    .map(([name, value]) => `${name}=${encodeURIComponent(value).replaceAll("'", '%27')}`)
    .join('&');

const OUTPUTS =
  "{% assign a = request.params['q'] %}{% assign p = a | split: '|' %}{% assign d = params.q | url_decode | split: '|' %}\nA[{{ request.params.q }}] B[{{ a }}] C[{{ p[0] }}] D[{{ d[0] }}] E[{% for x in p %}{{ x }}{% endfor %}] F[{{ a | replace: 'zzz', '' }}] G[{{ params.q }}]";

test('a request value prints encoded once, a piece of a split twice and a url-decoded one as sent', async () => {
  const expected = `\nA[${ONCE}|tail] B[${ONCE}|tail] C[${TWICE}] D["<&'] E[${TWICE}tail] F[${ONCE}|tail] G[${ONCE}|tail]`;
  assert.equal(await site()(OUTPUTS), expected);
  assert.equal(await site({ encoding: 'true' })(OUTPUTS), expected);
  assert.equal(
    await site({ observed: { liquidRuntimeCompatibility: 'observed' } })(OUTPUTS),
    expected,
    'the encoding does not depend on the runtime compatibility',
  );
});

test('Site/EnableDefaultHtmlEncoding false prints every request value as sent', async () => {
  assert.equal(
    await site({ encoding: 'false' })(OUTPUTS),
    `\nA["<&'|tail] B["<&'|tail] C["<&'] D["<&'] E["<&'tail] F["<&'|tail] G["<&'|tail]`,
  );
});

test('a greater-than sign is encoded like the other characters', async () => {
  assert.equal(await site()(`${PREPARE}{{ a }}|{{ p[0] }}`, { q: 'x>y|z' }), 'x&gt;y|z|x&amp;gt;y');
});

const ROWS = [
  ['{{ p[0] }}', TWICE],
  ['{{ p[0] | escape }}', TWICE],
  ['{{ a | escape }}', `${TWICE}|tail`],
  ['{{ p | first }}', ONCE],
  ['{% assign f = p | first %}{{ f }}', ONCE],
  ["{{ p | join: '|' }}", `${ONCE}|tail`],
  ["{{ p[0] | append: '' }}", ONCE],
  ['{{ p[0] | strip }}', ONCE],
  ["{{ p[0] | replace: 'zzz', '' }}", ONCE],
  ["{{ a | append: '' }}", `${ONCE}|tail`],
  ['{{ a | strip }}', `${ONCE}|tail`],
  ["{{ a | replace: 'zzz', '' }}", `${ONCE}|tail`],
  ['{{ a | downcase }}', `${ONCE}|tail`],
  ['{{ p[0] | url_decode }}', ONCE],
  ['{{ p[0] | upcase }}', '&QUOT;&LT;&AMP;&#39;'],
  ['{{ a | slice: 0, 3 }}', '&qu'],
  ['{{ a | size }}', '25'],
  ['{{ params.q | size }}', '25'],
  ['{{ p[0] | size }}', '20'],
  ['{{ p | size }}', '2'],
  ['{{ params.q | url_decode | size }}', '9'],
  ["{% assign d = params.q | url_decode | split: '|' %}{{ d[0] | size }}", '4'],
  ['{{ p[0] | url_encode }}', '%26quot%3B%26lt%3B%26amp%3B%26%2339%3B'],
  ['{{ params.q | url_decode }}', SENT],
  ['{% capture c %}{{ a }}{% endcapture %}{{ c }}', SENT],
  ["{% assign l = 'x&y|z' | split: '|' %}{{ l[0] }}", 'x&y'],
];
for (const [source, expected] of ROWS)
  test(`${source} prints the recorded text`, async () => {
    assert.equal(await site()(PREPARE + source), expected);
  });

test('a split that finds no delimiter prints its one element encoded once', async () => {
  assert.equal(await site()(`${PREPARE}{{ p[0] }}|{{ p | size }}`, { q: 'a&b' }), 'a&amp;b|1');
});

const truth = (left, operator, right) => `{% if ${left} ${operator} '${right}' %}T{% else %}F{% endif %}`;
const comparisons = (left) =>
  [
    ['==', 'a&b'],
    ['==', 'a&amp;b'],
    ['contains', 'a&b'],
    ['contains', '&amp;'],
  ]
    .map(([operator, right]) => truth(left, operator, right))
    .join('');

test('a request value compared directly matches the text as sent', async () => {
  const render = site();
  for (const left of ['request.params.w', 'params.w']) assert.equal(await render(comparisons(left)), 'TFTF', left);
});

test('an assigned value, a piece of a split and its first element match only the encoded text', async () => {
  const render = site();
  const query = { w: 'a&b|c' };
  const prepare =
    "{% assign v = request.params.w | split: '|' %}{% assign f = v | first %}{% assign w = request.params.w %}";
  for (const left of ['v[0]', 'f']) assert.equal(await render(prepare + comparisons(left), query), 'FTFT', left);
  assert.equal(await render(`{% assign w = request.params.w %}${comparisons('w')}`), 'FTFT');
  const cases = (name) => `{% case ${name} %}{% when 'a&b' %}sent{% when 'a&amp;b' %}encoded{% endcase %}`;
  assert.equal(await render(prepare + cases('v[0]') + cases('f'), query), 'encodedencoded');
  assert.equal(await render(`{% assign w = request.params.w %}${cases('w')}`), 'encoded');
});

test('request.query, path_and_query and url keep their own percent encoding and are encoded once', async () => {
  const render = site();
  assert.equal(await render('{{ request.query }}'), '?q=%22%3C%26%27%7Ctail&amp;w=a%26b');
  assert.equal(await render('{{ request.path_and_query }}'), '/orders/?q=%22%3C%26%27%7Ctail&amp;w=a%26b');
  assert.equal(await render("{{ request.url | split: '?' | last }}"), 'q=&quot;&lt;%26%27|tail&amp;w=a%26b');
});

const FETCH =
  '{% assign a = request.params[\'q\'] %}{% assign p = a | split: \'|\' %}{% fetchxml q %}<fetch><entity name="x_order"><attribute name="x_name"/><filter><condition attribute="{{ p[0] }}" operator="like" value="%{{ p[1] }}%"/></filter></entity></fetch>{% endfetchxml %}';

test('a piece of a split is encoded once inside fetchxml', async () => {
  const queries = [];
  const fetchXml = async (xml) => {
    queries.push(xml);
    return { entities: [] };
  };
  const condition = (value) =>
    `<fetch><entity name="x_order"><attribute name="x_name"/><filter><condition attribute="x_name" operator="like" value="%${value}%"/></filter></entity></fetch>`;
  for (const [encoding, quoted, ampersand] of [
    [undefined, '&quot;quoted&quot;', 'a&amp;b'],
    ['false', '"quoted"', 'a&b'],
  ]) {
    queries.length = 0;
    const render = site({ encoding, options: { fetchXml } });
    await render(FETCH, { q: 'x_name|"quoted"' });
    await render(FETCH, { q: 'x_name|a&b' });
    await render(FETCH, { q: 'x_name|order' });
    assert.deepEqual(queries, [quoted, ampersand, 'order'].map(condition), String(encoding));
  }
});

/** Serves one web template without header and footer over two rows; answers the raw body for a query. */
async function servedTemplate(t, source, encoding) {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({ name: 'Orders', source });
  files['Main.pagetemplate.yml'] += '\nadx_usewebsiteheaderandfooter: false';
  if (encoding !== undefined)
    files['sitesetting.yml'] +=
      `\n- adx_sitesettingid: s3\n  adx_name: Site/EnableDefaultHtmlEncoding\n  adx_value: "${encoding}"`;
  const state = monitorState({
    rows: [
      { x_itemid: '11111111-1111-4111-8111-000000000001', x_name: 'First "quoted" order' },
      { x_itemid: '11111111-1111-4111-8111-000000000002', x_name: 'Second <a&b> 50% order' },
    ],
  });
  const { sim } = await startMonitorRuntime(closers, { prefix: 'liquid-request-encoding-', files, state });
  return async (query) => {
    const response = await fetch(`${sim.url}/?${encoded(query)}`);
    assert.equal(response.status, 200);
    return response.text();
  };
}

const SERVED_FETCH =
  "{% assign p = request.params['q'] | split: '|' %}{% fetchxml q %}" +
  '<fetch><entity name="x_item"><attribute name="x_name"/><order attribute="x_name"/><filter><condition attribute="{{ p[0] }}" operator="like" value="%{{ p[1] }}%"/></filter></entity></fetch>' +
  '{% endfetchxml %}ROWS[{% for e in q.results.entities %}{{ e.x_name }};{% endfor %}] XML[{{ q.xml }}]';

test('a served fetchxml with split request text finds its rows and prints their names unencoded', async (t) => {
  const body = await servedTemplate(t, SERVED_FETCH);
  const quoted = await body({ q: 'x_name|"quoted"' });
  assert.match(quoted, /ROWS\[First "quoted" order;\]/);
  assert.ok(quoted.includes('value="%&quot;quoted&quot;%"'), quoted);
  const ampersand = await body({ q: 'x_name|a&b' });
  assert.match(ampersand, /ROWS\[Second <a&b> 50% order;\]/);
  assert.ok(ampersand.includes('value="%a&amp;b%"'), ampersand);
});

test('without default encoding a quote or ampersand breaks the served fetchxml with an inline error', async (t) => {
  const body = await servedTemplate(t, SERVED_FETCH, 'false');
  for (const q of ['x_name|"quoted"', 'x_name|a&b'])
    // The parser's own message is the FetchXML engine's; here the error is inline, without rows or query text.
    assert.match(await body({ q }), /Liquid error: [^\n]+ROWS\[\] XML\[\]/, q);
  assert.match(await body({ q: 'x_name|order' }), /ROWS\[First "quoted" order;Second <a&b> 50% order;\]/);
});

test('a served web template without header and footer prints the recorded text', async (t) => {
  const body = await servedTemplate(t, OUTPUTS);
  assert.equal(
    await body({ q: SENT }),
    `\nA[${ONCE}|tail] B[${ONCE}|tail] C[${TWICE}] D["<&'] E[${TWICE}tail] F[${ONCE}|tail] G[${ONCE}|tail]`,
  );
});

// @test-kind unproven: applies the recorded rule to forms without a capture: user text, direct and assigned values in fetchxml, a direct value and a piece of a list in capture, filter arguments, include parameters and loops.
test('forms without a capture follow the same rule', async () => {
  const xml = [];
  const render = site({
    options: {
      portal: {
        templates: { part: { id: 'part', name: 'part', source: "{{ given }}{% if given == 'a&b' %}T{% endif %}" } },
      },
      fetchXml: async (query) => (xml.push(query), { entities: [] }),
    },
  });
  const cases = [
    ['{% capture c %}{{ params.q }}{% endcapture %}{{ c }}', SENT],
    [`${PREPARE}{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}`, ONCE],
    ["{{ 'x' | append: params.w }}", 'xa&amp;b'],
    ["{% include 'part' given: params.w %}", 'a&amp;bT'],
    ['{% assign r = request.params %}{{ r.w }}', 'a&amp;b'],
    ['{% for x in params.w %}{{ x }}{% endfor %}', 'a&amp;b'],
    ['{{ params.w | xml_escape }}', 'a&amp;b'],
    ["{{ params.w | default: 'x' }}", 'a&amp;b'],
    ["{{ params.none | default: 'x&y' }}", 'x&y'],
    ["{% assign params = 'x&y' %}{{ params }}", 'x&y'],
  ];
  for (const [source, expected] of cases) assert.equal(await render(source), expected, source);
  const query = (value) =>
    `<fetch><entity name="x_order"><filter><condition attribute="x_name" operator="eq" value="${value}"/></filter></entity></fetch>`;
  const fetched = async (value) => {
    xml.length = 0;
    await render(`${PREPARE}{% fetchxml q %}${query(value)}{% endfetchxml %}`);
    return xml;
  };
  assert.deepEqual(await fetched('{{ params.w | escape }}'), [query('a&amp;b')]);
  assert.deepEqual(await fetched('{{ params.w }}'), [query('a&b')]);
});
