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
  ['{% assign b = params.q | url_decode %}{{ b | size }}', '9'],
  ["{% assign d = params.q | url_decode | split: '|' %}{{ d[0] | size }}", '4'],
  ['{{ p[0] | url_encode }}', '%26quot%3B%26lt%3B%26amp%3B%26%2339%3B'],
  ['{% assign b = params.q | url_decode %}{{ b }}', SENT],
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
  return async (query, headers) => {
    const response = await fetch(`${sim.url}/?${encoded(query)}`, { headers });
    assert.equal(response.status, 200);
    return response.text();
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
      await render(`{% assign a = request.params.q %}{% fetchxml r %}${query(printed)}{% endfetchxml %}`, { q });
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
    ['{{ params.q | url_decode | json }}', `"${ONCE}|tail"`],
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
  assert.equal(await render('{{ params.q | url_decode | json }}', query), '"<b>&quot;&amp;"');
  assert.equal(await render('{{ params.q | url_decode | strip_html }}', query), '&quot;&amp;');
});

test('fetchxml gets a decoded value escaped, except percent-encoded markup', async () => {
  const xml = [];
  const render = page({}, { fetchXml: async (query) => (xml.push(query), { entities: [] }) });
  const source = '{% fetchxml r %}<fetch a="{{ params.q | url_decode }}"/>{% endfetchxml %}';
  await render(source, { q: `"<&'` });
  await render(source, { q: '%3C' });
  assert.deepEqual(xml, [`<fetch a="${ONCE}"/>`, '<fetch a="<"/>']);
});

test('a value that an assignment filters, splits or appends prints as sent', async () => {
  const render = page();
  const tail = SENT;
  for (const [source, expected] of [
    ['{% assign x = params.q | url_decode %}{{ x }}', tail],
    ['{% assign x = params.q | url_decode %}{{ x | json }}', `"${tail}"`],
    ['{% assign a = params.q %}{{ a | url_decode }}', tail],
    ["{% assign d = params.q | url_decode | split: '|' %}{{ d | first }}", `"<&'`],
    ["{% assign d = params.q | url_decode | split: '|' %}{{ d.first }}", `"<&'`],
    ["{% assign d = params.q | url_decode | split: '|' %}{% for x in d %}{{ x }}{% endfor %}", `"<&'tail`],
    ["{% assign p = params.q | split: '|' %}{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}", `"<&'`],
    ["{% assign p = params.w | split: '|' %}{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}", 'a&b'],
    ["{% assign s = 'x' | append: params.q %}{{ s | json }}", `"x${tail}"`],
    ["{% assign s = 'x' | append: params.q %}{{ s | strip }}", `x${tail}`],
    ["{% assign s = 'x' | append: params.q %}{% capture c %}{{ s }}{% endcapture %}{{ c }}", `x${tail}`],
    ['{% assign a = params.q %}{% capture c %}{{ a }}{% endcapture %}{{ c | strip }}', tail],
  ])
    assert.equal(await render(source), expected, source);
});

test('a piece of a decoded split matches the text as sent', async () => {
  const source = "{% assign d = params.q | url_decode | split: '|' %}";
  assert.equal(await site()(source + comparisons('d[0]'), { q: 'a&b|c' }), 'TFTF');
});

test('cycle, filter arguments and include parameters take the text as sent', async () => {
  const render = page({ part: '{{ given }}' });
  for (const [source, expected] of [
    ['{% cycle params.q %}', SENT],
    ['{% assign a = params.q %}{% cycle a %}', SENT],
    ["{{ 'x' | prepend: params.q }}", `${SENT}x`],
    ["{{ 'x-y' | split: '-' | join: params.q }}", `x${SENT}y`],
    ["{% assign a = params.q %}{% include 'part' given: a %}", SENT],
    ["{% assign a = params.q %}{{ 'x' | append: a }}", `x${ONCE}|tail`],
    ['{% assign a = params.q %}{% for c in a %}{{ c }}{% endfor %}', `${ONCE}|tail`],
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
      '()()a&amp;b',
      source,
    );
  assert.match(
    await render('{% tablerow p in request.params %}{{ p[1] }}{% endtablerow %}'),
    /^Liquid error: The given key was not present in the dictionary\.$/,
  );
});

test('a filter error that quotes the text shows it encoded', async () => {
  const printed = await site()('{{ params.q | date: params.q }}');
  assert.ok(!printed.includes('"<'), printed);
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

test('an assigned user column prints as it is stored', async () => {
  const render = userSite();
  const name = '{% assign n = user.name %}';
  for (const [source, expected] of [
    [`${name}{{ n }}`, USER.name],
    [`${name}{{ n | append: '' }}`, USER.name],
    [`${name}{{ n | url_decode }}`, USER.name],
    [`${name}{{ n | size }}`, '5'],
    [`${name}{{ n | escape }}`, NAME],
    [`${name}{{ n | json }}`, `"${USER.name}"`],
    [`${name}{% capture c %}{{ n }}{% endcapture %}{{ c }}`, USER.name],
    ['{% assign n = user.marked %}{{ n }}', '<b>&'],
    // Encoded when the text holds a less-than sign.
    ['{% assign n = user.marked %}{{ n | json }}', '"&lt;b&gt;&amp;"'],
  ])
    assert.equal(await render(source), expected, source);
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

// @test-kind unproven: forms without a capture print the encoded text: an assigned user column as an argument, or in fetchxml when it holds a quote and an ampersand, the characters of a direct value, include with an assigned value, a member or a filter result of a list or object, and a piece of a split in a capture.
test('forms without a capture print the encoded text', async () => {
  const xml = [];
  const render = userSite({
    portal: { templates: { part: { id: 'part', name: 'part', source: '{{ part }}' } } },
    fetchXml: async (query) => (xml.push(query), { entities: [] }),
  });
  for (const [source, expected] of [
    [`${PREPARE}{% capture c %}{{ p[0] }}{% endcapture %}{{ c }}`, ONCE],
    ["{% assign n = user.name %}{{ 'x' | append: n }}", `x${NAME}`],
    ['{% assign n = user.name %}{% for x in n %}{{ x }}{% endfor %}', NAME],
    ['{% for x in params.w %}{{ x }}{% endfor %}', 'a&amp;b'],
    ["{% assign w = params.w %}{% include 'part' with w %}", 'a&amp;b'],
    ["{% assign w = params.w %}{{ w | default: 'x' }}", 'a&amp;b'],
    ['{% assign t = user.tags %}{{ t[0] }}{{ t.first }}', 'R&amp;DR&amp;D'],
    ["{{ user.tags | join: ',' }}", 'R&amp;D,x'],
    ["{{ user.tags | join: ',' | escape }}", 'R&amp;D,x'],
    ['{% assign r = request.params %}{{ r.w }}', 'a&amp;b'],
    ["{{ params.none | default: 'x&y' }}", 'x&y'],
    ["{% assign params = 'x&y' %}{{ params }}", 'x&y'],
  ])
    assert.equal(await render(source), expected, source);
  await render('{% assign n = user.name %}{% fetchxml r %}<fetch a="{{ user.name }}" b="{{ n }}"/>{% endfetchxml %}');
  assert.deepEqual(xml, [`<fetch a="${NAME}" b="${NAME}"/>`]);
});

// @test-kind unproven: runs every filter over request and user text in an output; markup reaches the page only through url_decode of a percent-encoded parameter or user column, which is recorded.
test('no filter of an output prints the markup a visitor sent, except url_decode of percent-encoded text', async () => {
  const query = encoded({ q: '<img>', p: '%3Cimg%3E' });
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL }, { observed: { liquidEscapeOnce: 'passthrough' } });
  const user = { q: '<img>', p: '%3Cimg%3E', list: ['<img>'] };
  const context = { ...renderer.contextForPage(PAGE, `/orders/?${query}`), user };
  const heads = ['params.q', 'params.p', 'params.q | url_decode', 'params.p | escape', 'user.q', 'user.p', 'user.list'];
  const leaks = [];
  for (const head of [...heads, 'request.url', 'request.params'])
    for (const name of Object.keys(createFilters()))
      for (const call of [`${head} | ${name}`, `${head} | ${name}: ''`])
        if (/<img/i.test(await renderer.renderString(`{{ ${call} }}`, context))) leaks.push(call);
  assert.deepEqual(leaks, ['params.p | url_decode', 'params.p | escape | url_decode', 'user.p | url_decode']);
});

// @test-kind security: a page that prints every request value never shows a cookie, of the runtime or of any application on this machine, nor the server variables a hosted site adds; the hosted output is recorded and deliberately not followed.
test('request.params as a whole holds no cookie, in any output', async (t) => {
  const forms = [
    ['{{ request.params | json }}', '{"q":"a"}'],
    ['{{ params | json }}', '{"q":"a"}'],
    ['{% assign r = request.params %}{{ r | json }}', '{"q":"a"}'],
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

// @test-kind security+observation: recorded live 2026-12-22, two equal runs each: url_decode prints percent-encoded markup of a parameter and, as the only filter, of a user column (without a quote in it); of request.url it prints a single quote and an ampersand and no other markup, and of request.query it decodes one level; for the other texts nothing was recorded
test('url_decode in an output prints no markup from the address, a changed user column or a whole collection', async () => {
  const query = encoded({ q: '%3Cimg title="a\'b&c"%3E' });
  const renderer = createPortalRenderer({ ...EMPTY_PORTAL }, { observed: {} });
  const context = {
    ...renderer.contextForPage(PAGE, `/orders/?${query}`),
    user: { name: '%3Cimg%3E%27%22', tags: ['%3Cimg%3E'] },
  };
  const render = (source) => renderer.renderString(source, context);
  assert.match(await render('{{ params.q | url_decode }}'), /^<img/, 'recorded for a parameter');
  assert.match(await render('{{ request.url | url_decode }}'), /a'b&c/, 'recorded for request.url');
  for (const head of [
    ...['url', 'path_and_query', 'query', 'raw_url', 'raw_url_encode'].map((name) => `request.${name}`),
    'user.name | strip',
    'user.tags.first',
    'params | json',
  ])
    for (const tail of [' | url_decode', ' | url_decode | url_decode', ' | strip | url_decode'])
      assert.doesNotMatch(await render(`{{ ${head}${tail} }}`), /[<>]|"a/, head + tail);
  assert.doesNotMatch(await render('{% assign j = params | json %}{{ j | url_decode }}'), /[<>"]/);
  assert.equal(await render('{{ user.name | url_decode }}'), '<img>&#39;&quot;', 'recorded for a user column');
  const twice = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '%3Cb%3E', c: 'x' })}`);
  assert.equal(await renderer.renderString('{{ request.query | url_decode }}', twice), '?q=%3Cb%3E&amp;c=x');
});

// @test-kind security+observation: recorded live 2026-12-22, two equal runs: a filter argument takes a quote and a greater-than sign of request.url decoded; a less-than sign was not recorded there, nor was any of them in a parameter or an assignment, which keep them percent-encoded, as in the address
test('request.url hands no tag to an argument and no markup to a parameter or an assignment', async () => {
  const portal = { ...EMPTY_PORTAL, templates: { part: { id: 'part', name: 'part', source: '{{ given }}' } } };
  const renderer = createPortalRenderer(portal, { observed: {} });
  const recorded = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '">', c: 'x' })}`);
  const append = "{{ 'x' | append: request.url }}";
  assert.equal(await renderer.renderString(append, recorded), 'xhttp://localhost/orders/?q=">&c=x');
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q: '"><img>' })}`);
  assert.equal(await renderer.renderString(append, context), 'xhttp://localhost/orders/?q=">%3Cimg>');
  for (const source of [
    "{% assign u = request.url | append: '' %}{{ u }}",
    "{% assign u = request.url | split: '?' %}{{ u[1] }}{{ u | join: '?' }}",
    "{% include 'part' given: request.url %}",
    '{% cycle request.url %}',
    '{% assign u = request.url %}{% capture c %}{{ u }}{% endcapture %}{{ c }}',
  ]) {
    const text = await renderer.renderString(source, context);
    assert.doesNotMatch(text, /[<>"]/, source);
    assert.match(text, /q=%22%3E%3Cimg%3E/, source);
  }
});

test('the first item of request.params prints nothing, as json too', async () => {
  const render = userSite();
  for (const filter of ['', ' | json'])
    assert.equal(await render(`{% for p in request.params limit: 1 %}({{ p${filter} }}){% endfor %}`), '()', filter);
});

// @test-kind security: the JSON of a later item of request.params was not recorded, so it stays encoded like that of the whole collection
test('a later item of request.params prints encoded as json', async () => {
  const renderer = createPortalRenderer(EMPTY_PORTAL, { observed: {} });
  const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ w: 'a&b', q: SENT })}`);
  const item = `{&quot;Key&quot;:&quot;q&quot;,&quot;Value&quot;:&quot;\\${ONCE}|tail&quot;}`;
  for (const source of [
    '{% for p in request.params offset: 1 %}{{ p | json }}{% endfor %}',
    '{% for p in params offset: 1 %}{% capture c %}{{ p | json }}{% endcapture %}{{ c }}{% endfor %}',
    '{% for p in params offset: 1 %}{% assign j = p | json %}{{ j }}{% endfor %}',
  ])
    assert.equal(await renderer.renderString(source, context), item, source);
});

// @test-kind security+observation: a visitor's text in a fetchxml body must not change the query; recorded live 2026-12-22, two equal runs, to be inserted as sent there are only a parameter as a filter argument, after an assign with a filter and as an include parameter, so every other form stays encoded
test('text made from request text stays encoded in a fetchxml body, unless it was recorded as sent', async () => {
  const attack = '"/></filter><filter type="or"><condition attribute="x_name" operator="ne" value="';
  const sent = [];
  const templates = {
    part: { id: 'part', name: 'part', source: '{% fetchxml r %}<v a="{{ given }}"/>{% endfetchxml %}' },
    own: { id: 'own', name: 'own', source: '{% fetchxml r %}<v a="{{ own }}"/>{% endfetchxml %}' },
  };
  const renderer = createPortalRenderer(
    { ...EMPTY_PORTAL, templates },
    { observed: {}, fetchXml: async (query) => (sent.push(query), { entities: [] }) },
  );
  const user = { ...USER, name: attack, tags: [attack] };
  const run = async (q, source) => {
    sent.length = 0;
    const context = renderer.contextForPage(PAGE, `/orders/?${encoded({ q })}`);
    await renderer.renderString(source, { ...context, user });
    assert.ok(sent.length > 0, source);
    return sent;
  };
  const body = (text, before = '') => `${before}{% fetchxml r %}<v a="${text}"/>{% endfetchxml %}`;
  const forms = [
    body('{{ params.q }}'),
    body("{{ params.q | append: '' }}"),
    body('{{ x | strip }}', '{% assign x = params.q %}'),
    body("{{ '%' | append: params.q | escape }}"),
    body('{{ x | escape }}', '{% assign x = params.q | url_decode %}'),
    body("{{ '%' | append: params.q | liquid }}"),
    body("{{ '%' | append: user.name }}"),
    body("{{ '%' | append: params.q | append: user.name }}"),
    body('{{ user.name | append: params.q }}'),
    body("{{ '%' | append: request.url }}"),
    body('{{ x }}', "{% assign x = user.name | append: '' %}"),
    body('{{ x[0] }}', "{% assign x = params.q | strip | split: '|' %}"),
    body('{{ x }}', '{% assign x = user.name %}'),
    body("{{ x | append: '' }}", '{% assign x = user.name %}'),
    body('{% cycle params.q %}'),
    body('{% for x in user.tags %}{{ x }}{% endfor %}'),
    body("{% assign j = user.tags | join: ',' %}{{ j }}"),
    body('{% assign x = params.q | strip %}{% for c in x %}{{ c }}{% endfor %}'),
    body('{{ c }}', '{% assign x = params.q | strip %}{% capture c %}{{ x }}{% endcapture %}'),
    body('{{ c }}', '{% capture c %}{% ifchanged %}{% cycle params.q %}{% endifchanged %}{% endcapture %}'),
    body("{{ c | append: '' }}", '{% assign x = params.q | strip %}{% capture c %}{{ x }}{% endcapture %}'),
    body('{{ params.q | liquid }}'),
    body('{% assign x = params | json %}{{ x }}'),
    "{% include 'own' with params.q %}",
    "{% include 'part' given: user.name %}",
  ];
  for (const source of forms) {
    for (const query of await run(attack, source)) assert.match(query, /^<v a="[^"<>]*"\/>$/, source);
  }
  // Percent-encoded text: url_decode of it in the output was recorded to break the query, and only a less-than sign may.
  const [decoded] = await run(encodeURIComponent(attack), body('{{ params.q | url_decode }}'));
  assert.doesNotMatch(decoded.slice(6, -3), /[">]/);
  const raw = [
    ["{{ '%' | append: params.q }}", '', '%'],
    ['{{ x }}', '{% assign x = params.q | url_decode %}', ''],
  ].map(([text, before, prefix]) => [body(text, before), prefix]);
  for (const [source, prefix] of [...raw, ["{% include 'part' given: params.q %}", '']])
    for (const q of ['a"b', 'a&b', attack]) assert.deepEqual(await run(q, source), [`<v a="${prefix}${q}"/>`], source);
});

test('an assigned user column in a fetchxml body is encoded for a quote and as stored for an ampersand', async () => {
  const sent = [];
  const renderer = createPortalRenderer(EMPTY_PORTAL, {
    observed: {},
    fetchXml: async (query) => (sent.push(query), { entities: [] }),
  });
  const source = '{% assign n = user.name %}{% fetchxml r %}{{ user.name }}|{{ n }}{% endfetchxml %}';
  for (const name of ['a"b', 'a&b'])
    await renderer.renderString(source, { ...renderer.contextForPage(PAGE, '/orders/'), user: { name } });
  assert.deepEqual(sent, ['a&quot;b|a&quot;b', 'a&amp;b|a&b']);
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

// @test-kind security: such text can add attributes to the query, and the error that names one must not print a tag on the page
test('the error of a query with request text in it prints no tag', async (t) => {
  const body = await servedTemplate(
    t,
    `{% fetchxml q %}<fetch><entity name="x_item"><filter><condition attribute="x_name" operator="eq" value="{{ 'x' | append: params.q }}"/></filter></entity></fetch>{% endfetchxml %}`,
  );
  const text = await body({ q: '" entityname="&lt;img src=x&gt;' });
  assert.match(text, /Liquid error: .*&lt;img src=x/);
  assert.doesNotMatch(text, /<img/);
});
