// @test-kind compatibility: Microsoft Learn Power Fx reference (Collect, Patch, Remove, Defaults, Text, Sort, "Operators") and the open-source engine's date arithmetic and format reader
// Collections as values, Patch and Remove over tables, date arithmetic and Text formats, at the evaluator boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFx } from '../lib/power-fx.mjs';
import { fromFx } from '../lib/power-fx-values.mjs';

const NOW = Date.UTC(2026, 11, 22, 14, 5, 6, 78);

/** Evaluates formulas one after another over the same variables; answers the last value. */
function session({ timeZone } = {}) {
  const variables = {};
  const host = { variables, now: () => NOW, timeZone };
  return (formula) => fromFx(evaluateFx(formula, { host }).value);
}
const evaluate = (formula, options) => session(options)(formula);
const refusal = (formula) => evaluate(`IfError(${formula}, "refused: " & FirstError.Message)`);

test('a variable keeps the rows it was given when the collection changes later', () => {
  const run = session();
  run('ClearCollect(items, {id: 1, n: "a"}, {id: 2, n: "b"}); Set(copy, items)');
  run('Collect(items, {id: 3, n: "c"})');
  assert.equal(run('CountRows(copy) & "/" & CountRows(items)'), '2/3');
  run('Set(copy, items); Remove(items, First(items)); Patch(items, First(items), {n: "changed"})');
  assert.equal(run('Concat(copy, n, ",")'), 'a,b,c');
  run('Set(copy, items); UpdateIf(items, id = 3, {n: "updated"}); RemoveIf(items, id = 2)');
  assert.equal(run('Concat(copy, n, ",") & "/" & Concat(items, n, ",")'), 'changed,c/updated');
  run('Set(copy, items); Clear(items)');
  assert.equal(run('CountRows(copy) & "/" & CountRows(items)'), '1/0');
});

test('ForAll over a collection visits every row it started with while the formula removes them', () => {
  const run = session();
  run('ClearCollect(items, {id: 1}, {id: 2}, {id: 3}); ForAll(items, Remove(items, ThisRecord))');
  assert.equal(run('CountRows(items)'), 0);
});

test('a collect inside the arguments of another collect keeps the rows of both', () => {
  const run = session();
  run('ClearCollect(items, {id: 1}); Collect(items, Collect(items, {id: 2}))');
  assert.equal(run('CountRows(items)'), 3);
});

test('Patch and Remove take every row of a table before they change the first one', () => {
  const run = session();
  run('ClearCollect(items, {id: 1, n: "a"}, {id: 2, n: "b"}, {id: 3, n: "c"})');
  run('Patch(items, Filter(items, id < 3), ForAll(Filter(items, id < 3), {n: "x"}))');
  assert.equal(run('Concat(items, n)'), 'xxc');
  run('Remove(items, Filter(items, id < 3))');
  assert.equal(run('Concat(items, id)'), '3');
});

test('Patch refuses a table of changes for one record', () => {
  const run = session();
  run('ClearCollect(items, {id: 1, n: "a"})');
  assert.equal(run('IsError(Patch(items, First(items), Table({n: "x"}, {n: "y"})))'), true);
  assert.equal(run('Concat(items, n)'), 'a', 'the refused call writes nothing');
});

test('Patch over Defaults adds a row even when the collection holds an equal one', () => {
  const run = session();
  run('ClearCollect(items, {n: Blank()}); Patch(items, Defaults(items), {n: "new"})');
  assert.equal(run('CountRows(items)'), 2);
  run('Patch(items, Defaults(items), {n: "new"})');
  assert.equal(run('CountRows(items)'), 3);
});

test('a later Sort is the leading order and a repeated column keeps its new direction', () => {
  const run = session();
  run('ClearCollect(items, {n: "b", q: 1}, {n: "a", q: 2}, {n: "c", q: 1})');
  assert.equal(run('Concat(Sort(Sort(items, n), q), n)'), 'bca');
  assert.equal(run('Concat(Sort(Sort(items, n), n, SortOrder.Descending), n)'), 'cba');
});

test('LookUp stops at the first match', () => {
  const run = session();
  run('ClearCollect(items, {id: 1, n: "a"}, {id: 2, n: "b"}, {id: 3, n: "c"})');
  run('ClearCollect(seen, {id: 0}); LookUp(items, !IsBlank(Collect(seen, {id: id})) && n = "b")');
  assert.equal(run('CountRows(seen)'), 3, 'the third row is not evaluated');
});

test('a number and a date add to a date in either order, and a time moves a date', () => {
  for (const [formula, expected] of [
    ['Text(1 + Date(2026, 3, 5), "yyyy-mm-dd")', '2026-03-06'],
    ['Text(Date(2026, 3, 5) + 1, "yyyy-mm-dd")', '2026-03-06'],
    ['Text(Date(2026, 3, 5) + Time(6, 30, 0), "yyyy-mm-dd hh:mm")', '2026-03-05 06:30'],
    ['Text(Time(6, 30, 0) + Date(2026, 3, 5), "yyyy-mm-dd hh:mm")', '2026-03-05 06:30'],
    ['Text(Date(2026, 3, 5) - Time(6, 0, 0), "yyyy-mm-dd hh:mm")', '2026-03-04 18:00'],
    ['Date(2026, 3, 5) - Date(2026, 3, 1)', 4],
  ])
    assert.equal(evaluate(formula, { timeZone: 'UTC' }), expected, formula);
});

test('two dates do not add and a date is not subtracted from a number', () => {
  assert.match(refusal('Text(Date(2026, 3, 5) + Date(2026, 3, 1))'), /^refused/);
  assert.match(refusal('Text(5 - Date(2026, 3, 1))'), /^refused/);
  assert.match(refusal('Text(Date(2026, 3, 1) + 200000000, "yyyy")'), /^refused/, 'no day so far away');
});

test('Text reads date placeholders in upper and lower case and prints fractions of a second', () => {
  const run = (formula) => evaluate(formula, { timeZone: 'UTC' });
  assert.equal(run('Text(Now(), "YYYY-MM-DD")'), '2026-12-22');
  assert.equal(run('Text(Now(), "yyyy-mm-dd HH:mm:ss.000")'), '2026-12-22 14:05:06.078');
  assert.equal(run('Text(Now(), "[$-en-US]dddd")'), 'Tuesday');
  assert.equal(run('Text(1772668800000, "yyyy-mm-dd")'), '2026-03-05', 'a number is read as Unix milliseconds');
});

test('Text reads the separators of a number format in the language the format names', () => {
  assert.equal(evaluate('Text(1234567.89, "[$-fr-FR]# ###,## €", "fr-FR")').replace(/\s/g, ' '), '1 234 567,89 €');
  assert.equal(evaluate('Text(1234.5, "[$-en-US]#,##0.00")'), '1,234.50');
});
