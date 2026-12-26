// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: the CSV and HTML text of a Table action over invented rows
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const ENDED = ['Succeeded', 'Failed'];
const table = (inputs) =>
  executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        T: { type: 'Table', inputs },
        End: { type: 'Compose', inputs: 'end', runAfter: { T: ENDED } },
      },
    },
    input: {},
    context: { background: true },
  }).actions.T;
const text = (format, from, columns) => {
  const { status, outputs } = table({ from, format, ...(columns ? { columns } : {}) });
  assert.equal(status, 'Succeeded');
  assert.deepEqual(Object.keys(outputs), ['body']);
  return outputs.body;
};
const csv = (...args) => text('CSV', ...args);
const html = (...args) => text('HTML', ...args);

test('every CSV row ends with a line break, and only a comma, a quote or a line break is quoted', () => {
  assert.equal(csv([{ a: 1, b: 'x' }]), 'a,b\r\n1,x\r\n');
  for (const [value, cell] of [
    ['a,b', '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ['a\nb', '"a\nb"'],
    ['a\r\nb', '"a\r\nb"'],
    ...[' a ', 'a\tb', 'a;b', '=1+1', '+1', '@@x', '\ufeffa', 'a\\b'].map((plain) => [plain, plain.replace('@@', '@')]),
    [null, ''],
    [true, 'True'],
    [false, 'False'],
    [1.5, '1.5'],
    [{}, '{}'],
    [[], '[]'],
    [{ x: 1 }, '"{""x"":1}"'],
    [[1, 2], '"[1,2]"'],
  ])
    assert.equal(csv([{ a: value }]), `a\r\n${cell}\r\n`, JSON.stringify(value));
});

test('the columns are every name of the rows in the order of appearance, or the ones given', () => {
  assert.equal(csv([{ a: 1 }, { b: 2, a: 3 }, { c: 4 }]), 'a,b,c\r\n1,,\r\n3,2,\r\n,,4\r\n');
  const columns = ['a,b', 'say "hi"', 'line\nbreak', '', ' x'].map((header) => ({ header, value: '@item()' })),
    header = '"a,b","say ""hi""","line\nbreak",, x\r\n';
  assert.equal(csv([1], columns), header + '1,1,1,1,1\r\n');
  assert.equal(csv([], columns), header);
  assert.equal(csv([]), '');
});

test('a Table of plain values needs its columns', () => {
  for (const format of ['CSV', 'HTML'])
    assert.equal(
      table({ from: [1, 2], format }).error.message,
      "The property 'columns' must be specified unless the 'from' property value is an array of objects.",
    );
});

test('an HTML table has no line breaks, and writes markup, quotes and Latin letters as references', () => {
  const cell = (value) => html([{ a: value }]).replace(/^.*<td>([^]*)<\/td>.*$/, '$1');
  assert.equal(
    html([{ a: 1, b: 'x' }]),
    '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>x</td></tr></tbody></table>',
  );
  assert.equal(cell(`"'<>&é€`), '&quot;&#39;&lt;&gt;&amp;&#233;€');
  assert.equal(cell(' a\t\r\nb '), ' a\t\r\nb ');
  assert.equal(html([]), '<table><tbody></tbody></table>');
});
