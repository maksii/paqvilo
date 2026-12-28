// @test-kind observation+security: recorded on a hosted Power Pages site, 2026-12-24, two or more agreeing runs: the texts of the errors. The site prints a quoted value as it is; that Mirage encodes it is a safeguard of its own and no observation
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';

const PAGE = { id: '00000000-0000-4000-8000-000000000001', url: '/', metadata: {} };
const ID = '00000000-0000-4000-8000-000000000002';

/** Prints a template whose `visitor` is a text with markup of the visitor: a page address carries it encoded twice. */
function render(source, sent) {
  const renderer = createPortalRenderer({
    // The recorded site answers arithmetic with a text by "Parameter count mismatch." (docs/configuration.md).
    observed: { liquidFilterErrors: 'observed' },
    templates: {},
    snippets: {},
    settings: {},
    pages: [],
    webFiles: [],
    records: [],
    website: {},
  });
  const query = new URLSearchParams({ q: sent, w: encodeURIComponent(sent) });
  return renderer.renderString(
    `{% assign visitor = params.w | url_decode %}${source}`,
    renderer.contextForPage(PAGE, `/?${query}`),
  );
}
const culture = (quoted) =>
  `Liquid error: Culture is not supported.\r\nParameter name: name\r\n${quoted} is an invalid culture identifier.`;
const missing = (quoted) => `Template "${quoted}" not found.`;

// [template, the text the visitor sent, what the site prints, what Mirage prints where it encodes the text]
const QUOTED = [
  ["{{ 5 | format: 'N2', visitor }}", '<b>x</b>', culture('<b>x</b>'), culture('&lt;b>x&lt;/b>')],
  ["{{ 5 | format: 'N2', visitor }}", 'a<b>x', culture('a<b>x'), culture('a&lt;b>x')],
  ["{{ 5 | format: 'N2', params.q }}", 'a&b', culture('a&b')],
  ['{% include visitor %}', 'a<b>x', missing('a<b>x'), missing('a&lt;b&gt;x')],
  ['{% include params.q %}', 'a< b&c', missing('a< b&c'), missing('a&lt; b&amp;c')],
  [`{% include 'a&b "c" d' %}`, '', missing('a&b "c" d'), missing('a&amp;b &quot;c&quot; d')],
  ["{% include 'a{b}' %}", '', missing('a{b}'), missing('a&#123;b}')],
];
const VISITOR_LIQUID = [
  ['{% <b>x %}', String.raw`Tag '{% <b>x %}' was not properly terminated with regexp: (?-mix:\%\})`],
  ['{{ <b>x', String.raw`Variable '{{ <b>x' was not properly terminated with regexp: (?-mix:\}\})`],
  ['{% include "a<b>x" %}', missing('a<b>x')],
  ['{{ 5 | format: "N2", "a<b>x" }}', culture('a<b>x')],
  ['{% if 1 zz<b> 2 %}t{% endif %}', 'Liquid error: Unknown operator zz<b>'],
  ['{% if %}<b>x', "Syntax Error in 'if' tag - Valid syntax: if [expression]"],
  ['{% for <b> %}', "Syntax Error in 'for' tag - Valid syntax: for [item] in [collection]"],
  ['{% zz<b>x %}', "Unknown tag 'zz'"],
  ['{% endif<b> %}', "Unknown tag 'endif'"],
  ['x{% endfor %}', "Unknown tag 'endfor'"],
  [
    '{% assign a = "x" | plus<b> %}',
    "Liquid syntax error: Error - Filter 'plus' does not have a default value for 'operand' and no value was supplied",
  ],
];
const decoded = (html) =>
  html
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#123;', '{')
    .replaceAll('&amp;', '&');

test('an error that quotes a text of the visitor has the recorded words, and the text cannot become a tag', async () => {
  for (const [source, sent, recorded, local = recorded] of QUOTED) {
    const printed = await render(source, sent);
    assert.equal(printed, local, source);
    assert.equal(decoded(printed), recorded, source);
    assert.doesNotMatch(printed, /<[a-z/]/i, source);
  }
});

test('the other errors do not quote the text', async () => {
  const NO_CAST = "Invalid cast from 'System.String' to ";
  const NULLABLE_DATE =
    "'System.Nullable`1[[System.DateTime, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089]]'.";
  for (const [source, printed] of [
    ['{{ 5 | plus: visitor }}', 'Liquid error: Parameter count mismatch.'],
    ['{{ 5 | divided_by: visitor }}', 'Liquid error: Parameter count mismatch.'],
    ['{{ visitor | date_add_days: 1 }}', `Liquid error: ${NO_CAST}${NULLABLE_DATE}`],
    ['{% for i in (1..visitor) %}{{ i }}{% endfor %}', 'Liquid error: Input string was not in a correct format.'],
    [
      '{{ visitor | currency: visitor, visitor }}',
      `Liquid error: ${NO_CAST}'Adxstudio.Xrm.Web.Mvc.Liquid.EntityDrop'.`,
    ],
    [`{{ entities[visitor]['${ID}'].name }}`, ''],
    ["{{ visitor | date: 'yyyy' }}", '<b>x</b>'],
  ])
    assert.equal(await render(source, '<b>x</b>'), printed, source);
});

test('the errors of Liquid that the visitor sent have the recorded words, and no text in them becomes a tag', async () => {
  for (const [sent, recorded] of VISITOR_LIQUID) {
    const printed = await render('R[{{ visitor | liquid }}] after', sent);
    assert.equal(decoded(printed), `R[${recorded}] after`, sent);
    assert.doesNotMatch(printed, /<[a-z/]/i, sent);
  }
  // A block of the visitor that holds a broken one.
  const nested = await render('{{ visitor | liquid }}', '{% substitution %}{% <b>x %}{% endsubstitution %}');
  assert.doesNotMatch(nested, /<b/);
});

const TEXT = `a<b c="1">&&#39;x`;
test('a filter that takes no text says so without quoting it, for every recorded filter', async () => {
  const cast = (from, to) => `Liquid error: Invalid cast from 'System.${from}' to '${to}'.`;
  const DATE =
    'System.Nullable`1[[System.DateTime, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089]]';
  const FORMAT = 'Liquid error: Input string was not in a correct format.';
  const groups = [
    [
      'Liquid error: Parameter count mismatch.',
      [
        '5 | plus: visitor',
        '5 | minus: visitor',
        '5 | times: visitor',
        '5 | divided_by: visitor',
        '5 | modulo: visitor',
      ],
    ],
    [
      FORMAT,
      ['decimals', 'round', 'take', 'skip', 'truncate', 'truncate_words', 'slice', 'file_size']
        .concat('invariant_culture_decimal_value')
        .map((name) => `5 | ${name}: visitor`),
    ],
    [
      FORMAT,
      ['ceil', 'floor', 'round', "format: 'N2'", 'invariant_culture_decimal_value: 2', 'file_size'].map(
        (call) => `visitor | ${call}`,
      ),
    ],
    [cast('Int32', 'System.Collections.IEnumerable'), ['5 | batch: visitor', '5 | join: visitor']],
    [cast('Int32', 'Adxstudio.Xrm.Web.Mvc.Liquid.UserDrop'), ['5 | has_role: visitor']],
    [cast('Int32', DATE), ['5 | date_add_days: visitor']],
    [
      cast('String', DATE),
      ['date_add_days: 1', 'date_add_months: 1', 'date_to_iso8601', 'date_to_rfc822', 'date_to_utc'].map(
        (call) => `visitor | ${call}`,
      ),
    ],
    [TEXT, ['visitor | base64_decode', "visitor | date: 'yyyy'", 'visitor | at_least: 1']],
    ['5', ['5 | at_least: visitor', '5 | split: visitor', '5 | date: visitor', '5 | replace: visitor, visitor']],
  ];
  for (const [printed, calls] of groups)
    for (const call of calls) assert.equal(await render(`{{ ${call} }}`, TEXT), printed, call);
});
