// @test-kind contract: what the bounded reading of page scripts takes as script, comment, string and regular expression (docs/static-analysis.md); the sources are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptScan } from '../lense/analysis/script-scan.mjs';
import { replaceHtmlComments, replaceLiquidComments } from '../mirage/lib/text-scanning.mjs';

const TICK = '`';
/** The code of a source with every run of blanked or white characters as one space. */
const codeOf = (source, kind = 'js') => new ScriptScan(source, kind).code.replaceAll(/\s+/g, ' ').trim();

// @test-kind security: a script element ends where a browser ends it, so that no script is read as markup or the other way round
test('a script ends at every spelling of its end tag that a browser accepts', () => {
  const ends = [
    '</script>',
    '</script >',
    '</SCRIPT>',
    '</ScRiPt\n>',
    '</script\t\n bar>',
    '</script foo="bar">',
    '</script/>',
  ];
  for (const end of ends) {
    const source = `<script>one(1);${end}<p title="it's (">text</p><script src="a">two(2);${end}`;
    const scan = new ScriptScan(source, 'html');
    const opened = scan.pairs.map((pair) => source.slice(pair.open, pair.close + 1));
    assert.deepEqual(opened, ['(1)', '(2)'], end);
  }
  // Another element, and a text in the script that only begins like the tag.
  for (const other of ['</scripts>', '</script-x>', '</ script>']) {
    const source = `<script>a('${other}', (2));</script>(3)`;
    assert.equal(new ScriptScan(source, 'html').pairs.length, 2, other);
  }
});

test('only the closed scripts of markup are read, and a text without any is read whole', () => {
  const pairs = (source) => new ScriptScan(source, 'html').pairs.length;
  assert.equal(pairs('(1)<script>(2)</script>(3)'), 1);
  assert.equal(pairs('<script>(1)</script><script>(2)'), 1);
  assert.equal(pairs('(1)<script>(2)'), 2);
  assert.equal(pairs('(1)<script (2)'), 2);
  assert.equal(pairs('(1)'), 1);
});

test('comments of markup are blanked in place, and one that nothing closes stays', () => {
  const blank = (comment) => '.'.repeat(comment.length);
  assert.equal(replaceHtmlComments('a<!--b-->c<!--\n--->d<!--e', blank), 'a........c.........d<!--e');
  assert.equal(
    replaceLiquidComments('a{% comment %}b{%- endcomment -%}c{%comment%}d', () => ''),
    'ac{%comment%}d',
  );
  const source = '<script><!-- a(1) -->{% comment %}b(2){% endcomment %}c(3)</script>';
  const scan = new ScriptScan(source, 'html');
  assert.equal(scan.text.length, source.length);
  assert.deepEqual(
    scan.pairs.map(({ open }) => open),
    [source.indexOf('(3)')],
  );
});

test('a regular expression is told from a division, with its classes and escapes', () => {
  const cases = [
    ['x = /a(b/g; f()', 'x = ; f()'],
    ['x = /[/(]/; f()', 'x = ; f()'],
    [String.raw`x = /[\](]\/(/i; f()`, 'x = ; f()'],
    [String.raw`x = /\/\/(/; f()`, 'x = ; f()'],
    ['return /(/.test(a)', 'return .test(a)'],
    ['x = a / (b) / c', 'x = a / (b) / c'],
    // Nothing closes these on their line, so they start no expression.
    ['x = /(a\n/ b', 'x = /(a / b'],
    ['x = /[(/ a\n]/ b', 'x = /[(/ a ]/ b'],
    ['x = /[(] a\n/ b', 'x = /[(] a / b'],
    ['x = /(\\\n/ b', 'x = /(\\ / b'],
    // The first slash starts none, a later one of the same line does.
    ['x = /[ + /(/', 'x = /[ +'],
  ];
  for (const [source, code] of cases) assert.equal(codeOf(source), code, source);
  assert.equal(codeOf(`x = ${TICK}a(\${b(/(/)})${TICK}; {{ c( }} d()`), `x = ${TICK} b( ) ${TICK}; d()`);
});

// @test-kind security: a page source of any size must not pin the analysis; the former patterns took about 3 to 35 seconds for 50,000 repetitions of most of these texts
test('a source with thousands of openings that nothing closes is read in one pass', () => {
  const times = 50_000;
  const sources = [
    ['js', '=/['],
    ['js', '=/[', ']'],
    ['js', String.raw`\/`, '', '=/'],
    ['js', '{{'],
    ['js', '{%\n', '%}'],
    ['html', '<!--'],
    ['html', '{%comment%}'],
    ['html', '<script>'],
    ['html', '<script '],
  ];
  for (const [kind, unit, after = '', before = ''] of sources) {
    const source = before + unit.repeat(times) + after;
    const start = performance.now();
    const scan = new ScriptScan(source, kind);
    const took = performance.now() - start;
    assert.equal(scan.code.length, source.length);
    assert.ok(took < 2500, `${JSON.stringify(before + unit + after)}: ${took} ms`);
  }
});
