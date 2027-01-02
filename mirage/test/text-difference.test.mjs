// @test-kind contract: the difference of two texts is bounded, and a drafted replace makes exactly the hosted text or is not used (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { replacedText } from '../lib/corrections-apply.mjs';
import { replacementSteps, textDifference } from '../lib/text-difference.mjs';

const LINES = Array.from({ length: 60 }, (_, index) => (index % 7 ? `<p>Line ${index}</p>` : '</div>'));
const TEXT = LINES.join('\n');
const swapped = (from, to) => TEXT.replace(from, () => to);

test('the steps of a small change give exactly the other text, and find nothing to do in it', () => {
  for (const [name, [other, count]] of Object.entries({
    'a changed line': [swapped('Line 20<', 'Row 20<'), 1],
    'a removed line': [swapped('<p>Line 30</p>\n', ''), 1],
    'an added line': [swapped('<p>Line 30</p>', '<p>Line 30</p>\n<p>New</p>'), 1],
    'a repeated line that changed once': [swapped('<p>Line 27</p>\n</div>', '<p>Line 27</p>\n</section>'), 1],
    'an added copy of a repeated line': [swapped('<p>Line 1</p>', '<p>Line 1</p>\n</div>'), 1],
    'two places': [swapped('Line 3<', 'Row 3<').replace('Line 50<', 'Row 50<'), 2],
    'a text that leaves one line and appears in another': [
      swapped('Line 20<', 'Row 20<').replace('Line 40<', 'Line 20<'),
      2,
    ],
    'a last line break': [`${TEXT}\n`, 1],
    'a pattern of String.replace': [swapped('Line 20<', "$& $' $$ 20<"), 1],
  })) {
    const steps = replacementSteps(TEXT, other);
    assert.equal(steps?.length, count, name);
    const counted = steps.map((step) => ({ ...step, count: 1 }));
    assert.equal(replacedText(TEXT, counted).text, other, name);
    assert.equal(replacedText(other, counted).status, 'not-needed', name);
  }
});

test('a text that changed in most lines, in too many places or is short has no steps', () => {
  const all = LINES.map((line) => line.replace('p', 'b')).join('\n');
  const long = Array.from({ length: 900 }, (_, index) => `<p>A line with the number ${index}</p>`);
  const many = long.map((line, index) => (index % 30 ? line : line.replace('line', 'row'))).join('\n');
  for (const [from, to] of [
    [TEXT, all],
    [long.join('\n'), many],
    ['one\ntwo', 'one\nthree'],
  ])
    assert.equal(replacementSteps(from, to), null);
});

test('a difference shows the changed lines with two lines around them', () => {
  assert.deepEqual(textDifference(TEXT, swapped('Line 20<', 'Row 20<')), {
    removed: 1,
    added: 1,
    lines: [
      '@@ line 19, now line 19 @@',
      '  <p>Line 18</p>',
      '  <p>Line 19</p>',
      '- <p>Line 20</p>',
      '+ <p>Row 20</p>',
      '  </div>',
      '  <p>Line 22</p>',
    ],
    omitted: 0,
    isWhole: true,
  });
  assert.equal(textDifference('one', 'two'), null);
});

test('a difference is bounded in its lines and in the length of each', () => {
  const { lines, removed, omitted, isWhole } = textDifference(TEXT, `${'x'.repeat(5000)}\nend`);
  assert.equal(lines.length, 60);
  assert.equal(removed, 60);
  assert.deepEqual([omitted, isWhole], [3, false]);
  const cut = textDifference('a\nb', `${'x'.repeat(5000)}\nb`);
  assert.equal(cut.isWhole, false);
  assert.equal(cut.lines[2], `+ ${'x'.repeat(200)}… (5000 characters)`);
});
