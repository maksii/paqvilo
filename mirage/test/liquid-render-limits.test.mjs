// @test-kind contract: a render that never ends or a large template must not stop the runtime; the depth limit of 80 is DotLiquid's Context.Push
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { createFilters } from '../lib/liquid-filters.mjs';
import { LiquidEngine, LiquidSyntaxError } from '../lib/liquid-engine.mjs';
import { NetDecimal, NetDouble } from '../lib/liquid-dotnet.mjs';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** An invented site: one page of template Main, `templates` by name, and an optional website header and footer. */
function site({ source = '', templates = {}, header, footer, settings = {}, snippets = {}, rewrite = false }) {
  const all = {};
  const add = (n, name, text) => {
    const template = { id: id(n), name, source: text, metadata: { id: id(n), kind: 'webtemplate' } };
    all[id(n)] = template;
    all[name] = template;
  };
  add(1, 'Main', source);
  Object.entries(templates).forEach(([name, text], index) => add(10 + index, name, text));
  const website = { id: id(900), name: 'Contoso' };
  for (const [n, name, text] of [
    [800, 'Header', header],
    [801, 'Footer', footer],
  ])
    if (text) {
      add(n, name, text);
      website[`adx_${name.toLowerCase()}webtemplateid`] = id(n);
    }
  const page = (n, url, pageTemplateId) => ({
    id: id(n),
    name: 'Page',
    title: 'Page',
    url,
    parentId: null,
    pageTemplateId,
    html: '',
    metadata: { id: id(n) },
  });
  const rewriteUrl = '~/Pages/Page.aspx';
  return {
    format: 'standard',
    templates: all,
    website,
    pages: [page(500, '/', rewrite ? id(601) : id(600)), page(501, '/web/', id(600)), page(502, '/rewrite/', id(601))],
    pageTemplates: [
      { id: id(600), name: 'Web', webTemplateId: id(1), useHeaderFooter: true, metadata: {} },
      {
        id: id(601),
        name: 'Rewrite',
        rewriteUrl,
        metadata: { adx_type: 756150000, adx_rewriteurl: rewriteUrl },
      },
    ],
    snippets,
    settings,
    webFiles: [],
    records: [],
  };
}
// Without the depth limit these renders end the process or, with this limit, answer 500.
const LIMITS = { render: { timeLimitMs: 3000 } };
const tooDeep = (result) => result.diagnostics.some((entry) => entry.message === 'Nesting too deep');
const SUBSTITUTED = (name) => `a{% substitution %}{% include '${name}' %}{% endsubstitution %}`;

test('a template that comes back to itself through a substitution block reaches the depth limit', async () => {
  const cases = {
    'includes itself': site({ source: "{% include 'Nav' %}", templates: { Nav: SUBSTITUTED('Nav') } }),
    'includes a template that includes it': site({
      source: "{% include 'A' %}",
      templates: { A: SUBSTITUTED('B'), B: "b{% include 'A' %}" },
    }),
    'a snippet that prints itself': site({
      source: "{% editable snippets 'S' %}",
      snippets: { S: "s{% substitution %}{% editable snippets 'S' %}{% endsubstitution %}" },
    }),
    'in a header': site({ header: SUBSTITUTED('Header') }),
  };
  for (const [name, portal] of Object.entries(cases)) {
    const result = await createPortalRenderer(portal, LIMITS).renderPage('/');
    assert.equal(result.status, 200, name);
    assert.ok(tooDeep(result), name);
  }
});

test('a substitution block in a cached header reaches the depth limit on every request', async () => {
  const renderer = createPortalRenderer(
    site({ header: SUBSTITUTED('Header'), settings: { 'Header/OutputCache/Enabled': 'true' } }),
    LIMITS,
  );
  for (let request = 0; request < 2; request++) {
    const result = await renderer.renderPage('/');
    assert.equal(result.status, 200);
    assert.ok(tooDeep(result), `request ${request}`);
  }
});

test('a legal chain of 70 templates through substitution blocks still renders', async () => {
  const templates = Object.fromEntries(
    Array.from({ length: 70 }, (_, n) => [`T${n}`, n === 69 ? 'end' : SUBSTITUTED(`T${n + 1}`)]),
  );
  const result = await createPortalRenderer(site({ source: "{% include 'T0' %}", templates }), LIMITS).renderPage('/');
  assert.match(result.html, /a{69}end/);
  assert.equal(tooDeep(result), false);
});

test('a component whose own Liquid comes back to its tag reaches the depth limit', async () => {
  const tag = "{% entitylist name:'Cases' %}{% endentitylist %}";
  let rendered = 0;
  const renderer = createPortalRenderer(site({ source: tag }), {
    ...LIMITS,
    // As a list's custom JavaScript renders (lib/platform.mjs renderLiquid).
    renderComponent: async (_tag, _args, context) => {
      rendered++;
      return `<div>${await renderer.renderString(tag, context)}</div>`;
    },
  });
  const result = await renderer.renderPage('/');
  assert.equal(result.status, 200);
  assert.ok(tooDeep(result));
  assert.ok(rendered <= 81, `rendered ${rendered} times`);
});

test('group_by and uniq over thousands of distinct numbers do not compare every pair', async () => {
  const filters = createFilters({});
  const rows = Array.from({ length: 20000 }, (_, n) => ({ whole: n, half: n + 0.5 }));
  const started = performance.now();
  assert.equal((await filters.group_by(rows, 'whole')).length, rows.length);
  assert.equal((await filters.group_by(rows, 'half')).length, rows.length);
  assert.equal(filters.uniq(rows.map((row) => row.whole)).length, rows.length);
  // Comparing every pair took minutes for this many rows.
  assert.ok(performance.now() - started < 5000, 'the filters are linear');
});

// @test-kind compatibility: .NET object.Equals (Int32, Decimal, Double, DateTime, String), which LINQ GroupBy and Distinct use
test('group_by and uniq keep values apart that object.Equals keeps apart', async () => {
  const filters = createFilters({});
  const decimal = (text) => NetDecimal.parse(text);
  const shared = { name: 'Contoso' };
  const values = [
    5,
    decimal('5.0'),
    decimal('5.00'),
    '5',
    'n:int:5',
    0,
    -0,
    null,
    undefined,
    true,
    'true',
    1,
    'a',
    'A',
    new Date(1000),
    new Date(1000),
    shared,
    shared,
    { name: 'Contoso' },
    decimal('12345678901234567890.1'),
    decimal('12345678901234567890.2'),
    2 ** 53,
    2 ** 53 + 2,
    new NetDouble(NaN),
    new NetDouble(NaN),
    new NetDouble(Infinity),
  ];
  const groups = await filters.group_by(
    values.map((value, at) => ({ value, at })),
    'value',
  );
  assert.deepEqual(
    groups.map((group) => group.get('items').map((item) => item.at)),
    [
      [0],
      [1, 2],
      [3],
      [4],
      [5, 6],
      [7, 8],
      [9],
      [10],
      [11],
      [12],
      [13],
      [14, 15],
      [16, 17],
      [18],
      [19],
      [20],
      [21],
      [22],
      [23, 24],
      [25],
    ],
  );
  // The first value of a group names it, and the groups keep the order in which they first appear.
  assert.equal(groups[1].get('key'), values[1]);
  assert.equal(filters.uniq(values).length, groups.length);
  assert.deepEqual(filters.uniq([[3, [1]], [1, 3], 2]), [3, 1, 2]);
});

test('a template of 160,000 tokens parses without moving its token list for each token', () => {
  const engine = new LiquidEngine({});
  const started = performance.now();
  engine.parse('{{ a }}x\n'.repeat(80000));
  // Moving the list took about 20 s.
  assert.ok(performance.now() - started < 5000, 'the parse is linear');
  for (const source of ['{% raw %}{{ a }}', '{% comment %}{{ a }}', '{% if a %}x', '{% literal %}x'])
    assert.throws(() => engine.parse(source), LiquidSyntaxError, source);
});

const FORM = "{% entityform name:'Quick' %}";
const form = { renderComponent: async (_tag, args) => `<form data-form="${args.name}"></form>` };
const region = (html, tag) => new RegExp(String.raw`<${tag} data-x>.*?</${tag}>`).exec(html)?.[0];
const ignored = (result) => result.diagnostics.filter((entry) => entry.code === 'liquid-form-tag-ignored').length;

// @test-kind unproven: the local rules that a Rewrite page renders no form tag from its copy and that a cached copy has the inputs of the request that filled it, put together; no recording has both
test('a cached header or footer keeps the form tag rule of the page that filled it', async () => {
  const settings = { 'Header/OutputCache/Enabled': 'true', 'Footer/OutputCache/Enabled': 'true' };
  for (const part of ['header', 'footer']) {
    const portal = () => site({ [part]: `<nav data-x>${FORM}</nav>`, settings });
    let renderer = createPortalRenderer(portal(), form);
    for (const url of ['/rewrite/', '/rewrite/', '/web/']) {
      const result = await renderer.renderPage(url);
      assert.equal(region(result.html, 'nav'), '<nav data-x></nav>', `${part} ${url}`);
      assert.equal(ignored(result), 1, `${part} ${url} reports the tag`);
    }
    renderer = createPortalRenderer(portal(), form);
    for (const url of ['/web/', '/rewrite/'])
      assert.match(region((await renderer.renderPage(url)).html, 'nav'), /<form data-form="Quick">/, `${part} ${url}`);
  }
});

// @test-kind unproven: a substitution block reads the current request (recorded); that its form tag follows the page shown is a local decision
test('a form tag in a substitution block of a cached header follows the page that is shown', async () => {
  const header = `<nav data-x>{% substitution %}${FORM}{% endsubstitution %}</nav>`;
  const renderer = createPortalRenderer(site({ header, settings: { 'Header/OutputCache/Enabled': 'true' } }), form);
  for (const [url, shown] of [
    ['/rewrite/', false],
    ['/web/', true],
    ['/rewrite/', false],
  ])
    assert.equal((await renderer.renderPage(url)).html.includes('<form data-form="Quick">'), shown, url);
});
