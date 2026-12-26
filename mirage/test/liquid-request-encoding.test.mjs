// @test-kind observation: hosted Power Pages captures (2026-12-22, each output recorded at least twice with equal results, signed-in contact, enhanced data model): raw page bodies of one web template without header and footer that prints, assigns, filters, splits, loops over, captures and compares request values, with Site/EnableDefaultHtmlEncoding unset and set to false; restated on an invented site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { createFilters } from '../lib/liquid-filters.mjs';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const PAGE = { id: '00000000-0000-4000-8000-000000000001', url: '/orders/', metadata: {} };
const SENT = `"<&'|tail`;
const ONCE = '&quot;&lt;&amp;&#39;';
const TWICE = '&amp;quot;&amp;lt;&amp;amp;&amp;#39;';
const PREPARE = "{% assign a = request.params['q'] %}{% assign p = a | split: '|' %}";

const EMPTY_PORTAL = {
  templates: {},
  snippets: {},
  settings: {},
  pages: [],
  webFiles: [],
  records: [],
  website: {},
  weblinks: {},
  sitemarkers: {},
  pageTemplates: [],
};

function site({ encoding, observed, options: { portal: portalSettings, ...options } = {} } = {}) {
  const portal = {
    ...EMPTY_PORTAL,
    settings: encoding === undefined ? {} : { 'Site/EnableDefaultHtmlEncoding': encoding },
    ...portalSettings,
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

// The url_decode assign is the last one of `params`, so its encoding goes to the first pipe, which splits the assigned value.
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
  assert.equal(await site()(`${PREPARE}{{ a }}|{{ p[0] }}`, { q: 'x>y|z' }), 'x&gt;y|z|x&gt;y');
});

const ROWS = [
  ['{{ p[0] }}', ONCE],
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
  ['{% assign b = params.q | url_decode %}{{ b | size }}', '9'],
  ["{% assign d = params.q | url_decode | split: '|' %}{{ d[0] | size }}", '4'],
  ['{{ p[0] | url_encode }}', '%26quot%3B%26lt%3B%26amp%3B%26%2339%3B'],
  ['{% assign b = params.q | url_decode %}{{ b }}', SENT],
  ['{% capture c %}{{ a }}{% endcapture %}{{ c }}', `${ONCE}|tail`],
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
  const prepare = "{% assign w = request.params.w %}{% assign v = w | split: '|' %}{% assign f = v | first %}";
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

// A query runs when the page reads its results.
const FETCH =
  '{% assign a = request.params[\'q\'] %}{% assign p = a | split: \'|\' %}{% fetchxml q %}<fetch><entity name="x_order"><attribute name="x_name"/><filter><condition attribute="{{ p[0] }}" operator="like" value="%{{ p[1] }}%"/></filter></entity></fetch>{% endfetchxml %}{% assign read = q.results %}';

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
  return async (query, headers) => {
    const response = await fetch(`${sim.url}/?${encoded(query)}`, { headers });
    assert.equal(response.status, 200);
    // Without the line end that the site adds to a page of a bare web template.
    return (await response.text()).replace(/\r\n$/, '');
  };
}

const SERVED_FETCH =
  "{% assign a = request.params['q'] %}{% assign p = a | split: '|' %}{% fetchxml q %}" +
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

// The second follow-up: four values of q, each read four times with equal answers.
const once = (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const VALUES = [
  { q: 'Smith&Co', split: 'Smith', url: 'Smith%26amp%3BCo', size: '12' },
  { q: 'a"b', split: 'a', url: 'a%26quot%3Bb', size: '8' },
  { q: 'a&amp;b', split: 'a', url: 'a%26amp%3Bamp%3Bb', size: '11' },
  { q: 'a< b', split: 'a', url: 'a%26lt%3B+b', size: '7' },
];
const FORMS = [
  ['a captured direct value', '{% capture c %}{{ request.params.q }}{% endcapture %}{{ c }}', ({ q }) => once(q)],
  ['xml_escape', '{{ request.params.q | xml_escape }}', ({ q }) => once(once(q))],
  ['default on a value', "{{ request.params.q | default: 'x' }}", ({ q }) => once(q)],
  ['a default argument', '{{ request.params.none | default: request.params.q }}', ({ q }) => q],
  ['an append argument', "{{ 'A' | append: request.params.q }}", ({ q }) => `A${q}`],
  ['an assigned append result', "{% assign s = 'A' | append: request.params.q %}{{ s }}", ({ q }) => `A${q}`],
  ['a replace argument', "{{ 'AzB' | replace: 'z', request.params.q }}", ({ q }) => `A${q}B`],
  ['an include parameter', "{% include 'part' given: request.params.q %}", ({ q }) => `${q}|${q}`],
  ['json', '{{ request.params.q | json }}', ({ q }) => once(q)],
  ['split and first', "{{ request.params.q | split: '&' | first }}", ({ split }) => split],
  ['url_encode', '{{ request.params.q | url_encode }}', ({ url }) => url],
  ['size', '{{ request.params.q | size }}', ({ size }) => size],
];
for (const [name, source, expected] of FORMS)
  test(`${name} prints the recorded text for each value`, async () => {
    const templates = { part: { id: 'part', name: 'part', source: "{{ given }}|{{ given | append: '' }}" } };
    const render = site({ options: { portal: { templates } } });
    for (const value of VALUES) assert.equal(await render(source, { q: value.q }), expected(value), value.q);
  });

test('fetchxml gets the same encoded value from a direct, an escaped and an assigned request value', async () => {
  const xml = [];
  const render = site({ options: { fetchXml: async (query) => (xml.push(query), { entities: [] }) } });
  const query = (value) =>
    `<fetch><entity name="x_order"><filter><condition attribute="x_name" operator="eq" value="${value}"/></filter></entity></fetch>`;
  for (const { q } of VALUES)
    for (const printed of ['{{ request.params.q }}', '{{ request.params.q | escape }}', '{{ a }}']) {
      xml.length = 0;
      await render(
        `{% assign a = request.params.q %}{% fetchxml r %}${query(printed)}{% endfetchxml %}{% assign read = r.results %}`,
        { q },
      );
      assert.deepEqual(xml, [query(once(q))], printed);
    }
});

test('a quote without a partner does not hide the end of its tag', async () => {
  const source = `${PREPARE}{% if p[0] == '"<&\\'' %}raw {% endif %}{% if p[0] == "&quot;&lt;&amp;&#39;" %}once{% endif %}`;
  assert.equal(await site()(source), 'once');
});

// Everything below restates the third recording (2026-12-22, two equal runs of one page per template, signed in).
const page = (templates = {}, options = {}) =>
  site({
    options: {
      ...options,
      portal: {
        templates: Object.fromEntries(
          Object.entries(templates).map(([name, source]) => [name, { id: name, name, source }]),
        ),
      },
    },
  });

test('a tag with an open quote ends at its first end mark, also when the same quote follows on the page', async () => {
  assert.equal(await site()("[{% if params.w == 'a %}one{% endif %}] it's {{ params.w }}"), "[] it's a&amp;b");
});

test('a filter of an output reads the encoded value, whichever filter comes first', async () => {
  const render = site();
  for (const [source, expected] of [
    ['{{ params.q | url_decode }}', `${ONCE}|tail`],
    ['{{ params.q | url_decode | json }}', `${ONCE}|tail`],
    ["{{ params.q | url_decode | append: '' }}", `${ONCE}|tail`],
    ["{{ params.q | url_decode | default: 'x' }}", `${ONCE}|tail`],
    ['{{ params.q | url_decode | escape }}', `${ONCE}|tail`],
    ['{% capture c %}{{ params.q | url_decode }}{% endcapture %}{{ c }}', `${ONCE}|tail`],
    ["{{ request.url | url_decode | split: '?' | last }}", "q=&quot;&lt;&'|tail&amp;w=a&b"],
  ])
    assert.equal(await render(source), expected, source);
});

test('url_decode of an output decodes percent-encoded markup after the encoding', async () => {
  const render = site();
  const query = { q: '%3Cb%3E"&' };
  assert.equal(await render('{{ params.q | url_decode }}', query), '<b>&quot;&amp;');
  assert.equal(await render('{{ params.q | url_decode | json }}', query), '<b>&quot;&amp;');
  assert.equal(await render('{{ params.q | url_decode | strip_html }}', query), '&quot;&amp;');
});

test('fetchxml gets a decoded value escaped, except percent-encoded markup', async () => {
  const xml = [];
  const render = page({}, { fetchXml: async (query) => (xml.push(query), { entities: [] }) });
  const source =
    '{% fetchxml r %}<fetch a="{{ params.q | url_decode }}"/>{% endfetchxml %}{% assign read = r.results %}';
  await render(source, { q: `"<&'` });
  await render(source, { q: '%3C' });
  assert.deepEqual(xml, [`<fetch a="${ONCE}"/>`, '<fetch a="<"/>']);
});

// Recorded 2026-12-22, two or three equal runs of each page: 354 templates that assign, filter, split, compare, capture,
// include and query text of the request and of the visitor. They show that the site writes ` | encode ` into each line of a
// template before it is parsed (lib/liquid-request-text.mjs).
const QUERY = { q: 'a&b"c' };
const FILTERS = ["default: ''", "replace: 'zz', ''", 'strip', "append: ''"];

test('one assign is encoded once, and every filter works on the encoded text', async () => {
  const render = site();
  for (const value of ['request.params.q', ...FILTERS.map((filter) => `request.params.q | ${filter}`)]) {
    const assign = `{% assign d = ${value} %}`;
    assert.equal(await render(`${assign}{{ d }}`, QUERY), 'a&amp;b&quot;c', value);
    assert.equal(await render(`${assign}{{ d | size }}`, QUERY), '14', value);
    assert.equal(
      await render(
        `${assign}{% if d contains 'a&b' %}raw{% endif %}{% if d contains 'a&amp;b' %}once{% endif %}`,
        QUERY,
      ),
      'once',
      value,
    );
  }
  assert.equal(await render("{% assign x = request.params.q | split: '|' %}{{ x[0] }}"), ONCE);
  assert.equal(await render('{% assign x = request.params.q | url_decode %}{{ x }}', { q: '%3Cb%3E' }), '<b>');
});

test('a query takes the encoded text of one assign and finds the stored one', async (t) => {
  const query = (filter) =>
    `{% assign d = request.params.q | ${filter} %}{% fetchxml one %}<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_name" operator="like" value="%{{ d }}%"/></filter></entity></fetch>{% endfetchxml %}I[{{ one.results.entities.size }}] XML[{{ one.xml }}]`;
  const body = await servedTemplate(t, query("default: ''"));
  for (const [q, value] of [
    ['a&b', 'a&amp;b'],
    ['"quoted"', '&quot;quoted&quot;'],
  ]) {
    const text = await body({ q });
    assert.match(text, /I\[1\]/, q);
    assert.ok(text.includes(`value="%${value}%"`), text);
  }
  const decoded = await servedTemplate(t, query('url_decode'));
  assert.match(
    await decoded({ q: '%3Cb%3E' }),
    /Liquid error: '<', hexadecimal value 0x3C, is an invalid attribute character\. Line 1, position \d+\./,
  );
});

test('of the assigns of one object on a line only the last is encoded, whatever its name and also in a branch that does not run', async () => {
  const render = site();
  const first = '{% assign a = params.w %}';
  for (const [source, expected] of [
    [`${first}{{ a }}`, 'a&amp;b'],
    [`${first}{% assign b = params.q %}{{ a }}`, 'a&b'],
    [`${first}{{ a }}{% assign a = params.w %}{{ a }}`, 'a&ba&amp;b'],
    [`${first}{% if false %}{% assign b = params.q %}{% endif %}{{ a }}`, 'a&b'],
    [`${first}{% assign b = request.params.w %}{{ a }}|{{ b }}`, 'a&amp;b|a&amp;b'],
    [`${first}{% assign b = 'x' %}{{ a }}`, 'a&amp;b'],
  ])
    assert.equal(await render(source), expected, source);
});

test('the encoding of a filtered assign goes before the first pipe after the first assign of the line, also in plain text', async () => {
  const render = site();
  const last = '{% assign a = request.params.w | strip %}';
  for (const [source, expected] of [
    [`{% assign t = 'x&y' %}T[m&n | k] ${last}{{ a }}`, 'T[m&n  | encode | k] a&b'],
    [`T[m&n | k] ${last}{{ a }}`, 'T[m&n | k] a&amp;b'],
    [`{% assign t = 'x&y' | upcase %}{{ t }}|${last}{{ a }}`, 'X&AMP;Y|a&b'],
    [`{% assign t = 'x&y' %}{{ t | escape }}|{{ t | escape }} ${last}{{ a }}`, 'x&amp;amp;y|x&amp;y a&b'],
  ])
    assert.equal(await render(source), expected, source);
});

test('each line of a template counts its own assigns and its own first pipe', async () => {
  const render = site();
  const strip = '{% assign b = params.w | strip %}{{ b }}';
  for (const [source, expected] of [
    ['{% assign a = params.w %}\n{% assign b = params.w %}{{ a }} {{ b }}', '\na&amp;b a&amp;b'],
    ['{% assign a = params.w %}{% assign b = params.w %}\n{{ a }} {{ b }}', '\na&b a&amp;b'],
    ["{% assign a = params.w | default: '' %}{{ a }}\r\n{% assign a = params.w %}{{ a }}", 'a&amp;b\r\na&amp;b'],
    [`{% assign t = 'x' %}\nT[m | n] ${strip}`, '\nT[m | n] a&amp;b'],
    [`{% assign t = 'x' %}T[m | n]\n${strip}`, 'T[m | n]\na&amp;b'],
    [`{% assign t = 'x' -%}\nT[m | n] ${strip}`, 'T[m | n] a&amp;b'],
  ])
    assert.equal(await render(source), expected, JSON.stringify(source));
});

test('a page with earlier filtered assigns and a later plain one on the same line prints each form as recorded', async (t) => {
  const forms = [
    "{% assign d = request.params.q | default: '' %}A[{{ d }}]",
    "{% assign r = request.params.q | replace: 'zz', '' %}B[{{ r }}]",
    "{% assign s = request.params.q | split: '|' %}C[{{ s[0] }}]",
    'D[{{ params.q | url_decode }}]',
    `{% assign u = user.fullname %}E[{% if u contains "O'B" %}same{% else %}differs{% endif %}] F[{{ u | json }}]`,
    "{% assign a = request.params.q %}{% assign p = a | split: '|' %}G[{% include 'part' v: p[0] %}]",
    "{% capture c %}{% for x in p %}{% assign kv = x | split: '~' %}{{ kv[0] }};{% endfor %}{% endcapture %}H[{{ c }}]",
  ];
  const others = [
    'D[a&amp;b&quot;c|d]',
    'E[differs] F[O&#39;Brien &lt;b&gt;]',
    'G[a&amp;b&quot;c]',
    'H[a&amp;b&quot;c;d;]',
  ];
  const templates = { part: { id: 'part', name: 'part', source: "{% assign e = v | replace: 'zz', '' %}{{ e }}" } };
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL, templates }, { observed: {} });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: 'a&b"c|d' })}`);
  const render = (source) => renderer.renderString(source, { ...context, user: { fullname: "O'Brien <b>" } });
  assert.equal(await render(forms.join(' ')), ['A[a&b"c|d]', 'B[a&b"c|d]', 'C[a&b"c]', ...others].join(' '));
  assert.equal(
    await render(forms.join('\n')),
    ['A[a&amp;b&quot;c|d]', 'B[a&amp;b&quot;c|d]', 'C[a&amp;b&quot;c]', ...others].join('\n'),
    'on lines of their own the same assigns are encoded',
  );
  const query =
    '{% fetchxml one %}<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_name" operator="like" value="%{{ d }}%"/></filter></entity></fetch>{% endfetchxml %}I[{{ one.results.entities.size }}]';
  const assign = "{% assign d = request.params.q | default: '' %}";
  const raw = await servedTemplate(t, `${assign}{% assign a = request.params.q %}${query}`);
  assert.match(
    await raw({ q: 'a&b"c|d' }),
    /Liquid error: '"' is an unexpected token\. The expected token is ';'\. Line 1, position \d+\.I\[\]/,
  );
  const alone = await servedTemplate(t, `${assign}${query}\n{% assign a = request.params.q %}`);
  assert.match(await alone({ q: 'quoted"' }), /I\[1\]/, 'alone on its line the same assign is encoded');
});

test('a value is encoded once at its assign and never again through split, include, cycle and capture', async () => {
  const xml = [];
  const render = page(
    { part: "{% assign e = v | replace: 'zz', '' %}{{ e }}", plain: '{{ v }}' },
    { fetchXml: async (query) => (xml.push(query), { entities: [] }) },
  );
  const condition = (name, value) => `<condition attribute="${name}" operator="like" value="%${value}%" />`;
  const expected = condition('x_name', 'a&amp;b&quot;') + condition('x_code', 'x');
  for (const value of [
    '{{ kv[1] }}',
    "{% include 'part' v: kv[1] %}",
    "{% include 'plain' v: kv[1] %}",
    '{% cycle c: kv[1] %}',
  ])
    for (const [q, printed] of [
      ['x_name~a&b"|x_code~x', expected],
      ['x_name~a&b"|', condition('x_name', 'a&amp;b&quot;')],
    ]) {
      xml.length = 0;
      const source = `{% assign a = request.params['q'] %}{% assign cols = a | split: '|' %}{% capture f %}{% for c in cols %}{% assign kv = c | split: '~' %}${condition('{{ kv[0] }}', value)}{% endfor %}{% endcapture %}{{ f }}{% fetchxml r %}{{ f }}{% endfetchxml %}{% assign read = r.results %}`;
      assert.equal(await render(source, { q }), printed, value);
      assert.deepEqual(xml, [printed], value);
    }
});

test('a text appended to a literal in an assign prints as sent, whatever follows', async () => {
  const render = page();
  for (const [source, expected] of [
    ["{% assign s = 'x' | append: params.q %}{{ s | json }}", `x${SENT}`],
    ["{% assign s = 'x' | append: params.q %}{{ s | strip }}", `x${SENT}`],
    ["{% assign s = 'x' | append: params.q %}{% capture c %}{{ s }}{% endcapture %}{{ c }}", `x${SENT}`],
  ])
    assert.equal(await render(source), expected, source);
});

test('a decoded and split assign holds the encoded text on a line of its own', async () => {
  const render = page();
  const source = "{% assign d = params.q | url_decode | split: '|' %}";
  for (const use of [
    '{{ d[0] }}',
    '{{ d.first }}',
    '{{ d | first }}',
    '{% capture c %}{{ d[0] }}{% endcapture %}{{ c }}',
  ])
    assert.equal(await render(source + use), ONCE, use);
  assert.equal(await render(`${source}{% for x in d %}{{ x }}{% endfor %}`), `${ONCE}tail`);
  assert.equal(await render(source + comparisons('d[0]'), { q: 'a&b|c' }), 'FTFT');
});

test('cycle, filter arguments and include parameters take the text as sent, and an assigned value encoded', async () => {
  const render = page({ part: '{{ given }}' });
  for (const [source, expected] of [
    ['{% cycle params.q %}', SENT],
    ['{% assign a = params.q %}{% cycle a %}', `${ONCE}|tail`],
    ["{{ 'x' | prepend: params.q }}", `${SENT}x`],
    ["{{ 'x-y' | split: '-' | join: params.q }}", `x${SENT}y`],
    ["{% include 'part' given: params.q %}", SENT],
    ["{% assign a = params.q %}{% include 'part' given: a %}", `${ONCE}|tail`],
    ["{% assign a = params.q %}{{ 'x' | append: a }}", `x${ONCE}|tail`],
    ['{% assign a = params.q %}{% for c in a %}{{ c }}{% endfor %}', `${ONCE}|tail`],
  ])
    assert.equal(await render(source), expected, source);
});

// @test-kind contract: the settings of a running site can change, and a template that was parsed before follows them
test('a change of Site/EnableDefaultHtmlEncoding reaches a template that is parsed already', async () => {
  const settings = {};
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL, settings }, { observed: {} });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ w: 'a&b' })}`);
  const source = '{% assign a = params.w | strip %}{{ a }}|{{ params.w }}';
  for (const [value, expected] of [
    [undefined, 'a&amp;b|a&amp;b'],
    ['False', 'a&b|a&b'],
    ['true', 'a&amp;b|a&amp;b'],
  ]) {
    settings['site/enabledefaulthtmlencoding'] = value;
    assert.equal(await renderer.renderString(source, context), expected, String(value));
  }
});

// @test-kind contract: the source inspection shows where each text of a page comes from, also around a filter that the site wrote into plain text
test('plain text around an inserted filter keeps its place in the source', async () => {
  const source = "{% assign t = 'x' %}<b>one</b> | <i>two</i>{% assign a = params.w | strip %}";
  const metadata = { id: 'main', kind: 'webtemplate', name: 'Main' };
  const templates = { Main: { id: 'main', name: 'Main', source, metadata } };
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL, sourceDir: null, templates }, { observed: {} });
  const { fragment, provenance } = await renderer.renderStringWithProvenance(
    source,
    renderer.contextForPage(PAGE, `/orders/?${encoded({ w: 'a&b' })}`),
    renderer.sourceIndex().templates.get('main'),
  );
  assert.equal(fragment.text, '<b>one</b>  | encode | <i>two</i>');
  const literal = fragment.intervals.filter((span) => span.mapping === 'literal');
  for (const span of literal)
    assert.equal(source.slice(span.sourceSpan.start, span.sourceSpan.end), fragment.text.slice(span.start, span.end));
  assert.equal(literal.map((span) => fragment.text.slice(span.start, span.end)).join(''), '<b>one</b> | <i>two</i>');
  const written = fragment.intervals.filter((span) => span.mapping !== 'literal');
  assert.deepEqual(
    written.map((span) => [
      span.mapping,
      fragment.text.slice(span.start, span.end),
      source.slice(span.sourceSpan.start, span.sourceSpan.end),
    ]),
    [['derived', ' | encode ', '|']],
  );
  assert.deepEqual(
    provenance.bindings.map(({ tag, mapping }) => [tag, mapping]),
    [
      ['b', 'literal'],
      ['i', 'literal'],
    ],
  );
});

// @test-kind unproven: the rule was recorded for a page and for each included web template apart; a snippet with an assign of its own was not recorded and is taken like an included template
test('each included template and snippet counts its own assigns', async () => {
  const portal = {
    templates: { part: { id: 'part', name: 'part', source: '{% assign b = params.w %}{{ b }}' } },
    snippets: { Note: '{% assign b = params.w %}{{ b }}' },
  };
  const render = site({ options: { portal } });
  assert.equal(await render("{% assign a = params.w %}{% include 'part' %}|{{ a }}"), 'a&amp;b|a&amp;b');
  assert.equal(await render("{% assign a = params.w %}{{ snippets['Note'] }}|{{ a }}"), 'a&amp;b|a&amp;b');
});

test('the site writes its filter into raw and comment blocks like into any other text', async () => {
  const lines = [
    [
      '{% raw %}{{ user.fullname }} {{ params.w }}{% endraw %}',
      '{{ user.fullname  | encode }} {{ params.w  | encode }}',
    ],
    ['{% comment %}{{ params.w }}{% endcomment %}X', 'X'],
    [
      '{% raw %}{% assign a = params.w %}{% endraw %}{% assign b = params.w %}{{ b }}',
      '{% assign a = params.w %}a&amp;b',
    ],
    [
      '{% raw %}{{ request.params.w | escape }} {{ params.w | upcase }}{% endraw %}',
      '{{ request.params.w | escape }} {{ params.w  | encode | upcase }}',
    ],
    [
      '{% assign c = params.w %}{% raw %}{% assign d = params.w %}{% endraw %}{{ c }}',
      '{% assign d = params.w  | encode %}a&b',
    ],
    [
      '{% raw %}a | b {{ user.fullname }}{% endraw %}{% assign e = params.w | strip %}{{ e }}',
      'a | b {{ user.fullname  | encode }}a&amp;b',
    ],
  ];
  const render = site();
  for (const [source, expected] of lines) assert.equal(await render(source), expected, source);
  const column = (index) => lines.map((line) => line[index]).join('\n');
  assert.equal(await render(column(0)), column(1), 'the lines of one page');
});

// @test-kind observation+security: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs: brackets directly behind the name of an object keep an assign as sent, and an output of request or user too, but not an output of params
test('brackets behind the name of an object decide what is encoded', async () => {
  const render = site();
  for (const [source, expected] of [
    ["{% assign a = params['w'] %}{{ a }}{{ params['w'] }}", 'a&ba&amp;b'],
    ["{% assign b = params.w %}{% assign a = params['w'] %}{{ a }} {{ b }}", 'a&b a&amp;b'],
    ["{{ request['params'].w }} {{ request.params['w'] }}", 'a&b a&amp;b'],
  ])
    assert.equal(await render(source), expected, source);
});

// @test-kind unproven: the plainest readings of the recorded rule. Recorded since, 2026-12-24, two agreeing runs, in liquid-request-encoding-lines.test.mjs: the assigns of params[k] and of request['params'].w, the name of an object in another case, a quoted escape and a substitution block
test('forms that were not recorded follow the plain reading of the rule', async () => {
  const render = site();
  const strip = '{% assign b = request.params.w | strip %}{{ b }}';
  for (const [source, expected] of [
    [`{% assign a = params.w %}{{ a }}#${strip}`, 'a&amp;b#a&amp;b'],
    [`{% assign a = params.w | strip %}{{ a }}#${strip}`, 'a&amp;amp;b#a&b'],
    ['{% assign a = params.w | escape %}{{ a }}', 'a&amp;b'],
    ['{%- assign a = params.w -%} {{- params.w -}}|{{ a }}', 'a&b|a&b'],
    ["{% assign k = 'w' %}{% assign a = params[k] %}{{ a }}{{ Params.w }}", 'a&ba&b'],
    ["{% assign a = request['params'].w %}{{ a }}", 'a&b'],
    ["{{ params.w | append: '| escape' }}", 'a&b| escape'],
    ['{% literal %}{{ params.w }}{% endliteral %}', '{{ params.w  | encode }}'],
    ['{% assign a = params.w %}{{ a }}{% comment %}{% assign a = params.w %}{% endcomment %}', 'a&b'],
    ['{% assign a = params.w %}{{ a }}\n{% comment %}{% assign a = params.w %}{% endcomment %}', 'a&amp;b\n'],
    [
      '{% substitution %}{{ params.w }}{% assign a = params.w | strip %}{{ a }}{% endsubstitution %}',
      'a&amp;amp;ba&amp;amp;b',
    ],
    [`{% assign t = 'x' %}{{ params.w }}#${strip}`, 'a&amp;b#a&amp;b'],
    [`{% assign t = 'x' %}[m | n] {% assign a = user.none | strip %}${strip}`, '[m  | encode  | encode | n] a&b'],
    ["{% assign a = params.w %}{% assign r = user | has_role: 'x' %}{{ a }}{{ r }}", 'a&amp;bfalse'],
  ])
    assert.equal(await render(source), expected, source);
});

test('include with a text renders the part once for each character as sent', async () => {
  assert.equal(await page({ part: '[{{ part }}]' })("{% include 'part' with params.w %}"), '[a][&][b]');
});

test('an entry of request.params prints nothing and tablerow refuses it', async () => {
  const render = site();
  for (const source of ['request.params', 'r'])
    assert.equal(
      await render(
        `{% assign r = request.params %}{% for p in ${source} %}({{ p[0] }}{{ p.key }}{{ p }}){% endfor %}{{ r.w }}`,
      ),
      '()()a&b',
      source,
    );
  assert.match(
    await render('{% tablerow p in request.params %}{{ p[1] }}{% endtablerow %}'),
    /^Liquid error: The given key was not present in the dictionary\.$/,
  );
});

test('date hands on a text that is no date, encoded', async () => {
  assert.equal(await site()('{{ params.q | date: params.q }}'), `${ONCE}|tail`);
});

// @test-kind unproven: what a hosted site prints when the error of a filter quotes the value was not recorded, except that date quotes a quotation mark as it is; an argument is taken as sent
test('a filter error quotes an argument as sent, without a tag', async () => {
  const render = site();
  const source = "{{ 5 | format: 'N2', params.q }}";
  const message = (quoted) =>
    `Liquid error: Culture is not supported.\r\nParameter name: name\r\n${quoted} is an invalid culture identifier.`;
  assert.equal(await render(source), message(SENT));
  assert.equal(await render(source, { q: '<img src=x>' }), message('&lt;img src=x>'));
});

// @test-kind unproven: a hosted site was recorded for default, json, split, url_encode, size, url_decode and date as the first filter of an output over a parameter, not for these
test('a filter of an output that was not recorded reads the encoded text', async () => {
  const render = site();
  for (const filter of ["append: ''", 'escape', "replace: 'zz', ''", 'strip', 'downcase'])
    assert.equal(await render(`{{ params.q | ${filter} }}`), `${ONCE}|tail`, filter);
  assert.equal(await render("{{ 'x' | append: params.q | strip }}"), `x${SENT}`, 'a filter after an argument');
});

test('a piece is encoded once in every use, with and without a delimiter in the text', async () => {
  const render = page({ part: '{{ given }}' });
  for (const use of [
    '{{ p[0] }}',
    '{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}',
    '{% cycle p[0] %}',
    "{% include 'part' given: p[0] %}",
    '{{ p[0] | url_decode }}',
    "{% assign k = p[0] | split: '~' %}{{ k | first }}",
  ])
    for (const q of ['a&b', 'a&b|']) assert.equal(await render(PREPARE + use, { q }), 'a&amp;b', use);
});

// A signed-in visitor's column, as stored; `tags` stands for the web roles.
const USER = { name: 'A&B"c', marked: '<b>&', tags: ['R&D', 'x'] };
/** Renders for USER and a query whose q is SENT and whose w is a&b. */
function userSite({ portal, ...options } = {}) {
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL, ...portal }, { observed: {}, ...options });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: SENT, w: 'a&b' })}`);
  return (source) => renderer.renderString(source, { ...context, user: USER });
}
const NAME = 'A&amp;B&quot;c';

test('a user column and every filter on it print encoded once', async () => {
  const render = userSite();
  for (const [source, expected] of [
    ['{{ user.name }}', NAME],
    ['{{ user.name | url_decode }}', NAME],
    ['{{ user.name | json }}', NAME],
    ["{{ user.name | append: '' }}", NAME],
    ['{{ user.name | escape }}', NAME],
    ['{{ user.name | size }}', '14'],
  ])
    assert.equal(await render(source), expected, source);
});

test('an assigned user column prints encoded once, with every filter and through a capture', async () => {
  const render = userSite();
  const name = '{% assign n = user.name %}';
  for (const [source, expected] of [
    [`${name}{{ n }}`, NAME],
    [`${name}{{ n | append: '' }}`, NAME],
    [`${name}{{ n | json }}`, NAME],
    [`${name}{{ n | size }}`, '14'],
    [`${name}{% capture c %}{{ n }}{% endcapture %}{{ c }}`, NAME],
    ['{% assign n = user.marked %}{{ n }}', '&lt;b&gt;&amp;'],
    [`${name}{% assign m = user.marked %}{{ n }}`, USER.name],
  ])
    assert.equal(await render(source), expected, source);
});

test('contains reads a user column as stored directly, and encoded after assign', async () => {
  const render = userSite();
  const contains = (left) =>
    `{% if ${left} contains 'A&B' %}raw{% endif %}{% if ${left} contains 'A&amp;B' %}encoded{% endif %}`;
  assert.equal(await render(contains('user.name')), 'raw');
  assert.equal(await render(`{% assign n = user.name %}${contains('n')}`), 'encoded');
});

test('a user column matches its stored text directly, and after assign only its encoded text', async () => {
  const render = userSite();
  const compared = (left) =>
    `{% if ${left} == 'A&B"c' %}stored{% endif %}{% if ${left} == 'A&amp;B&quot;c' %}encoded{% endif %}`;
  assert.equal(await render(compared('user.name')), 'stored');
  assert.equal(await render(`{% assign n = user.name %}${compared('n')}`), 'encoded');
});

test('a user column as an argument or an include parameter prints as it is stored', async () => {
  const render = userSite({ portal: { templates: { part: { id: 'part', name: 'part', source: '{{ given }}' } } } });
  assert.equal(await render("{{ 'x' | append: user.name }}"), `x${USER.name}`);
  assert.equal(await render("{% include 'part' given: user.name %}"), USER.name);
});

test('web role names print and compare as they are stored', async () => {
  const render = userSite();
  assert.equal(await render('{% for x in user.tags %}{{ x }};{% endfor %}'), 'R&D;x;');
  assert.equal(await render("{% assign j = user.tags | join: ',' %}{{ j }}"), 'R&D,x');
  assert.equal(await render("{% for x in user.tags %}{% if x == 'R&D' %}match{% endif %}{% endfor %}"), 'match');
});

// @test-kind unproven: these forms were not recorded one by one; they follow the recorded rule, and `encode` hands on a list as it is because a recorded assign of the joined web roles prints them as stored
test('further forms of request and user text follow the rule', async () => {
  const xml = [];
  const render = userSite({
    portal: { templates: { part: { id: 'part', name: 'part', source: '{{ part }}' } } },
    fetchXml: async (query) => (xml.push(query), { entities: [] }),
  });
  for (const [source, expected] of [
    [`${PREPARE}{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}`, ONCE],
    ["{% assign n = user.name %}{{ 'x' | append: n }}", `x${NAME}`],
    ['{% assign n = user.name %}{% for x in n %}{{ x }}{% endfor %}', NAME],
    ['{% for x in params.w %}{{ x }}{% endfor %}', 'a&b'],
    ["{% assign w = params.w %}{% include 'part' with w %}", 'a&amp;b'],
    ["{% assign w = params.w %}{{ w | default: 'x' }}", 'a&amp;b'],
    ['{% assign t = user.tags %}{{ t[0] }}{{ t.first }}', 'R&DR&D'],
    ["{{ user.tags | join: ',' }}", 'R&D,x'],
    ["{{ user.tags | join: ',' | escape }}", 'R&amp;D,x'],
    ['{{ user.tags[0] }}', 'R&amp;D'],
    ['{% assign r = request.params %}{{ r.w }}', 'a&b'],
    ["{{ params.none | default: 'x&y' }}", 'x&y'],
    // An output without a member of the object gets no filter, whatever the name stands for.
    ["{% assign params = 'x&y' %}{{ params }}", 'x&y'],
    ['{% for user in user.tags %}{{ user }}{% endfor %}', 'R&Dx'],
  ])
    assert.equal(await render(source), expected, source);
  await render(
    '{% assign n = user.name %}{% fetchxml r %}<fetch a="{{ user.name }}" b="{{ n }}"/>{% endfetchxml %}{% assign read = r.results %}',
  );
  assert.deepEqual(xml, [`<fetch a="${NAME}" b="${NAME}"/>`]);
});

// @test-kind unproven: runs every filter over request and user text in an output; markup reaches the page only through url_decode of a percent-encoded parameter or user column and through escape_once, which turns the encoding off; both are recorded (escape_once 2026-12-24, two agreeing runs).
test('no filter of an output prints the markup a visitor sent, except url_decode of percent-encoded text and escape_once', async () => {
  const query = encoded({ q: '<img>', p: '%3Cimg%3E' });
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL }, { observed: { liquidEscapeOnce: 'passthrough' } });
  // A list of the visitor, such as the web roles, goes on as it is and is not part of this.
  const user = { q: '<img>', p: '%3Cimg%3E' };
  const context = { ...renderer.contextForPage(PAGE, `/orders/?${query}`), user };
  const heads = ['params.q', 'params.p', 'params.q | url_decode', 'params.p | escape', 'user.q', 'user.p'];
  const leaks = [];
  for (const head of [...heads, 'request.url', 'request.params'])
    for (const name of Object.keys(createFilters()))
      for (const call of [`${head} | ${name}`, `${head} | ${name}: ''`])
        if (/<img/i.test(await renderer.renderString(`{{ ${call} }}`, context))) leaks.push(call);
  assert.deepEqual(leaks, [
    'params.q | escape_once',
    'params.p | url_decode',
    'params.q | url_decode | escape_once',
    'params.p | escape | url_decode',
    'user.q | escape_once',
    'user.p | url_decode',
    'request.url | escape_once',
  ]);
});

// @test-kind security: a page that prints every request value never shows a cookie, of the runtime or of any application on this machine, nor the server variables a hosted site adds; the hosted output is recorded and deliberately not followed.
test('request.params as a whole holds no cookie, in any output', async (t) => {
  const forms = [
    ['{{ request.params | json }}', '[q, a]'],
    ['{{ params | json }}', '[q, a]'],
    ['{% assign r = request.params %}{{ r | json }}', '[q, a]'],
    ['{% for p in request.params %}{{ p | json }}.{% endfor %}', '.'],
    ['{{ request.params | size }}', '1'],
    ['{% for p in request.params %}{{ p[0] }}{{ p }}.{% endfor %}', '.'],
    // What these print beside the values is not the subject.
    ['{{ request.params.first | json }}{{ request.params | first | json }}{{ request.params | join }}'],
    ['{{ request.params }}{{ request | json }}'],
  ];
  const names = [
    'theme',
    'ASP.NET_SessionId',
    '.AspNet.Other',
    '<i>x',
    'q',
    'mirage-session',
    '__RequestVerificationToken',
  ];
  const cookie = names.map((name) => `${name}=c00kie`).join('; ');
  const body = await servedTemplate(t, forms.map(([source]) => source).join('\n#'), 'false');
  const text = await body({ q: 'a' }, { cookie });
  assert.doesNotMatch(text, /c00kie|theme|AspNet|ASP\.NET|mirage|RequestVerification|HTTP_/i);
  const printed = text.split('\n#');
  for (const [index, [source, expected]] of forms.entries())
    if (expected) assert.equal(printed[index].trim(), expected, source);
});

// @test-kind contract: a page still reads a cookie of the site by its name, after a query value of that name
test('a cookie is read by its name only', async (t) => {
  const body = await servedTemplate(t, '{{ request.params.theme }}|{{ params["q"] }}|{{ request.params.q }}');
  assert.equal(await body({ q: 'a' }, { cookie: 'theme=dark; q=cookie' }), 'dark|a|a');
});

// @test-kind security+observation: recorded live 2026-12-22, two or three equal runs: an output is encoded before its first filter and never after it, so url_decode prints markup that a visitor percent-encoded; recorded for a parameter and a user column; an address and a filter before url_decode follow the recorded rule
test('url_decode in an output prints what a visitor percent-encoded, and only that', async () => {
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL }, { observed: {} });
  const context = {
    ...renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '%3Cimg title="a\'b&c"%3E' })}`),
    user: { name: '%3Cimg%3E%27%22<b>', tags: ['%3Cimg%3E'] },
  };
  const render = (source) => renderer.renderString(source, context);
  for (const [source, expected] of [
    ['{{ params.q | url_decode }}', '<img title=&quot;a&#39;b&amp;c&quot;>'],
    ['{{ params.q | strip | url_decode }}', '<img title=&quot;a&#39;b&amp;c&quot;>'],
    ['{{ request.url | url_decode }}', "http://localhost/orders/?q=%3Cimg title=&quot;a'b&c&quot;%3E"],
    ['{{ user.name | url_decode }}', `<img>'"&lt;b&gt;`],
    ['{{ user.name | url_decode | escape }}', '&lt;img&gt;&#39;&quot;&lt;b&gt;'],
    ['{{ params | json }}', '[q, %3Cimg title=&quot;a&#39;b&amp;c&quot;%3E]'],
  ])
    assert.equal(await render(source), expected, source);
  const plain = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '<img title="x">' })}`);
  for (const head of ['params.q', 'request.url', 'request.params', 'params', 'params | json'])
    for (const tail of ['', ' | strip', ' | json'])
      assert.doesNotMatch(await renderer.renderString(`{{ ${head}${tail} }}`, plain), /[<>"]/, head + tail);
  const twice = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '%3Cb%3E', c: 'x' })}`);
  assert.equal(await renderer.renderString('{{ request.query | url_decode }}', twice), '?q=%3Cb%3E&amp;c=x');
});

// @test-kind security+observation: recorded live 2026-12-22, two or three equal runs: an output of request.url encodes a decoded quote and less-than sign, and a filter argument takes a quote and a greater-than sign as sent; the less-than sign there, the parameter, the cycle and the assigns follow the recorded rule
test('request.url is encoded in an output and an assign, and as sent as an argument or a parameter', async () => {
  const portal = { ...EMPTY_PORTAL, templates: { part: { id: 'part', name: 'part', source: '{{ given }}' } } };
  const renderer = createPortalRenderer(portal, { observed: {} });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '"><i>', c: 'x' })}`);
  const encodedUrl = 'http://localhost/orders/?q=&quot;&gt;&lt;i&gt;&amp;c=x';
  for (const [source, expected] of [
    ["{{ 'x' | append: request.url }}", 'xhttp://localhost/orders/?q="><i>&c=x'],
    ["{% include 'part' given: request.url %}", 'http://localhost/orders/?q="><i>&c=x'],
    ['{% cycle request.url %}', 'http://localhost/orders/?q="><i>&c=x'],
    ['{{ request.url }}', encodedUrl],
    ["{% assign u = request.url | append: '' %}{{ u }}", encodedUrl],
    ["{% assign u = request.url | split: '?' %}{{ u | join: '?' }}", encodedUrl],
    ['{% assign u = request.url %}{% capture c %}{{ u }}{% endcapture %}{{ c }}', encodedUrl],
  ])
    assert.equal(await renderer.renderString(source, context), expected, source);
});

test('the first item of request.params prints nothing, as json too', async () => {
  const render = userSite();
  for (const filter of ['', ' | json'])
    assert.equal(await render(`{% for p in request.params limit: 1 %}({{ p${filter} }}){% endfor %}`), '()', filter);
});

// @test-kind security: a later item of request.params prints with json what it prints without it, and no markup
test('a later item of request.params prints no markup as json', async () => {
  const renderer = createPortalRenderer(EMPTY_PORTAL, { observed: {} });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ w: 'a&b', q: SENT })}`);
  for (const source of [
    '{% for p in request.params offset: 1 %}{{ p | json }}{% endfor %}',
    '{% for p in params offset: 1 %}{% capture c %}{{ p | json }}{% endcapture %}{{ c }}{% endfor %}',
    '{% for p in params offset: 1 %}{% assign j = p | json %}{{ j }}{% endfor %}',
  ])
    assert.equal(await renderer.renderString(source, context), '', source);
});

// @test-kind security+observation: recorded live 2026-12-22, two or three equal runs: an output and the last assign of an object insert encoded text, which cannot change the query; a filter argument, an include parameter and an earlier assign insert it as sent; a cycle, a loop and user text in these places follow the recorded rule
test('a fetchxml body gets encoded text from an output and an assign, and text as sent from everything else', async () => {
  const attack = '"/></filter><filter type="or"><condition attribute="x_name" operator="ne" value="';
  const sent = [];
  const templates = {
    part: { id: 'part', name: 'part', source: '{% fetchxml r %}<v a="{{ given }}"/>{% endfetchxml %}' },
  };
  const renderer = createPortalRenderer(
    { ...EMPTY_PORTAL, templates },
    { observed: {}, fetchXml: async (query) => (sent.push(query), { entities: [] }) },
  );
  const user = { ...USER, name: attack, tags: [attack] };
  const run = async (q, source) => {
    sent.length = 0;
    const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q })}`);
    await renderer.renderString(`${source}{% assign read = r.results %}`, { ...context, user });
    assert.equal(sent.length, 1, source);
    return sent[0];
  };
  const body = (text, before = '') => `${before}{% fetchxml r %}<v a="${text}"/>{% endfetchxml %}`;
  const safe = [
    body('{{ params.q }}'),
    body("{{ params.q | append: '' }}"),
    body('{{ x | strip }}', '{% assign x = params.q %}'),
    body('{{ x }}', "{% assign x = params.q | default: '' %}"),
    body('{{ x }}', '{% assign x = params.q | url_decode %}'),
    body("{{ '%' | append: params.q | escape }}"),
    body('{{ x | escape }}', "{% assign x = 'a' | append: params.q %}"),
    body('{{ x }}', "{% assign x = user.name | append: '' %}"),
    body('{{ x[0] }}', "{% assign x = params.q | strip | split: '|' %}"),
    body('{{ x }}', '{% assign x = user.name %}'),
    body("{{ x | append: '' }}", '{% assign x = user.name %}'),
    body('{% assign x = params.q | strip %}{% for c in x %}{{ c }}{% endfor %}'),
    body('{{ c }}', '{% assign x = params.q | strip %}{% capture c %}{{ x }}{% endcapture %}'),
    body('{{ params.q | liquid }}'),
    body('{% assign x = params | json %}{{ x }}'),
    body('{% assign x = request.params | json %}{{ x }}'),
    "{% assign x = params.q %}{% include 'part' given: x %}",
  ];
  for (const source of safe) assert.match(await run(attack, source), /^<v a="[^"<>]*"\/>$/, source);
  const raw = [
    [body("{{ '%' | append: params.q }}"), '%'],
    [body("{{ '%' | append: user.name }}"), '%'],
    [body('{{ x }}', '{% assign x = params.q | strip %}{% assign y = params.q %}'), ''],
    [body('{% cycle params.q %}'), ''],
    [body('{% for x in user.tags %}{{ x }}{% endfor %}'), ''],
    ["{% include 'part' given: params.q %}", ''],
    ["{% include 'part' given: user.name %}", ''],
  ];
  for (const [source, prefix] of raw) assert.equal(await run(attack, source), `<v a="${prefix}${attack}"/>`, source);
  assert.equal(await run(encodeURIComponent(attack), body('{{ params.q | url_decode }}')), `<v a="${attack}"/>`);
});

test('an assigned user column in a fetchxml body is encoded like the column itself', async () => {
  const sent = [];
  const renderer = createPortalRenderer(EMPTY_PORTAL, {
    observed: {},
    fetchXml: async (query) => (sent.push(query), { entities: [] }),
  });
  const source =
    '{% assign n = user.name %}{% fetchxml r %}{{ user.name }}|{{ n }}{% endfetchxml %}{% assign read = r.results %}';
  for (const name of ['a"b', 'a&b', "O'Brien <b>"])
    await renderer.renderString(source, { ...renderer.contextForPage(PAGE, '/orders/'), user: { name } });
  assert.deepEqual(sent, ['a&quot;b|a&quot;b', 'a&amp;b|a&amp;b', 'O&#39;Brien &lt;b&gt;|O&#39;Brien &lt;b&gt;']);
});

test('a served fetchxml with text inserted as sent answers the inline XML error', async (t) => {
  const query = (name, value) =>
    `{% fetchxml ${name} %}<fetch><entity name="x_item"><filter><condition attribute="x_name" operator="like" value="${value}"/></filter></entity></fetch>{% endfetchxml %}[{{ ${name}.results.entities.size }}]`;
  const body = await servedTemplate(
    t,
    [query('direct', '%{{ params.q }}%'), query('built', "{{ '%' | append: params.q | append: '%' }}")].join('\n#'),
  );
  assert.deepEqual((await body({ q: 'order' })).trim().split('\n#'), ['[2]', '[2]']);
  for (const q of ['a&b', 'quoted"']) {
    const [direct, argument] = (await body({ q })).trim().split('\n#');
    assert.equal(direct, '[1]', q);
    assert.match(argument, /^Liquid error: [^\n]+\[\]$/, q);
  }
});

// @test-kind security: such text can add attributes or elements to the query, and no error of the query, at the tag or at its results, prints any of it as a tag on the page
test('the error of a query with request text in it prints no tag', async (t) => {
  const body = await servedTemplate(
    t,
    `{% fetchxml q %}<fetch><entity name="x_item"><filter><condition attribute="x_name" operator="eq" value="{{ 'x' | append: params.q }}"/></filter></entity></fetch>{% endfetchxml %}[{{ q.results.entities.size }}]`,
  );
  // Dataverse refuses the attribute: the page prints the text of the portal, which repeats nothing of the query.
  const refused = await body({ q: '" entityname="&lt;img src=x&gt;' });
  assert.equal(refused.trim(), '[Liquid error: Exception has been thrown by the target of an invocation.]');
  // The text is no XML: the tag prints the error.
  for (const q of ['" &lt;img src=x&gt;="1', '"/><&lt;img src=x&gt; a="']) {
    const text = await body({ q });
    assert.match(text, /^\s*Liquid error: [^\n]+\[\]\s*$/, q);
    assert.doesNotMatch(text, /<img/, q);
  }
});
