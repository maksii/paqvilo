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
