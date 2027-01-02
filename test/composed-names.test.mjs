// @test-kind contract: the names that scripts put together are found in time that grows with the length of a source, also in one long line (docs/static-analysis.md, "Code that nothing uses"); the scripts are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposedNames } from '../lense/analysis/composed-names.mjs';
import { ScriptScan } from '../lense/analysis/script-scan.mjs';

const LENGTH = 200_000;
const BOUND_MS = 5000;
/** Whether a script puts the name loadOrders together and uses it as a name. */
function isComposed(text) {
  const scan = new ScriptScan(text, 'js');
  const source = { raw: text, text: scan.text, code: scan.code, scan, unit: { kind: 'js' }, functions: [] };
  return new ComposedNames([{ ...source, functionAt: () => null }]).has('loadOrders');
}
function assertInTime(text, expected, name) {
  const started = performance.now();
  const result = isComposed(text);
  const took = performance.now() - started;
  assert.equal(result, expected, name);
  assert.ok(took < BOUND_MS, `${name} took ${Math.round(took)} ms`);
}

// None of them gives a value to a name, however far a statement is read.
const LONG = {
  'one word': 'a'.repeat(LENGTH),
  spaces: `a${' '.repeat(LENGTH)}`,
  'many words': 'a '.repeat(LENGTH / 2),
  quotes: "a'".repeat(LENGTH / 2),
  comparisons: 'a=='.repeat(LENGTH / 4),
  signs: ' ='.repeat(LENGTH / 2),
};
for (const [name, line] of Object.entries(LONG)) {
  test(`a long statement before a composed text is read in time: ${name}`, () => {
    assertInTime(`${line} 'load' + kind; window[other]();`, false, name);
    assertInTime(`${line}; const held = 'load' + kind; window[held]();`, true, name);
  });
  test(`a long statement before the variable that holds the text is read in time: ${name}`, () => {
    const kept = "const held = 'load' + kind;";
    assertInTime(`${kept} ${line} held; window[other]();`, false, name);
    assertInTime(`${kept} ${line}; const other = held; window[other]();`, true, name);
  });
}

test('many places in one long line are read in time', () => {
  const kept = "const held = 'load' + kind;";
  for (const [name, line] of Object.entries({
    'mentions of the variable': 'held '.repeat(LENGTH / 5),
    'composed texts': "'load' + a ".repeat(LENGTH / 11),
  })) {
    assertInTime(`${kept} ${line}; window[other]();`, false, name);
    assertInTime(`${kept} ${line}; window[held]();`, true, name);
  }
});

for (const [text, expected] of [
  // The name that is given the composed text.
  ["const held = 'load' + kind; window[held]();", true],
  ["const given = { 'data-action' : 'load' + kind }; window[given['data-action']]();", true],
  ["kind ? held : other = 'load' + kind; window[held]();", true],
  ["held == 'load' + kind; window[held]();", false],
  ["held >= 'load' + kind; window[held]();", false],
  ["(held) => 'load' + kind; window[held]();", false],
  ["held = 1; 'load' + kind; window[held]();", false],
  // The variable that takes it over.
  ["const first = 'load' + kind; const held = first; window[held]();", true],
  ["const first = 'load' + kind; held == first; window[held]();", false],
  ["const first = 'load' + kind; held >= first; window[held]();", false],
  ["const first = 'load' + kind; held => first; window[held]();", false],
  ["const first = 'load' + kind; held = 1; run(first); window[held]();", false],
])
  test(`${expected ? 'a name' : 'no name'}: ${text}`, () => assert.equal(isComposed(text), expected));
