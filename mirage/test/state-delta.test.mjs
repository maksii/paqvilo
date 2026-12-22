// @test-kind contract: Paqvilo's own journal (docs/state-storage.md): the row operations that a commit writes for a changed table
import test from 'node:test';
import assert from 'node:assert/strict';
import { journalEntries, stateDelta } from '../lib/state-delta.mjs';

const mappings = { x_item: { idColumn: 'x_itemid' } };
const row = (id, name = `Row ${id}`) => ({ x_itemid: id, x_name: name });
const entriesOf = (before, after) => [
  ...journalEntries(stateDelta({ mappings, tables: { x_item: before } }, { mappings, tables: { x_item: after } })),
];
function replay(before, entries) {
  let rows = structuredClone(before);
  for (const { op, index, row } of entries)
    if (op === 'table') rows = [];
    else if (op === 'delete') rows.splice(index, 1);
    else rows.splice(index, op === 'set' ? 1 : 0, row);
  return rows;
}

test('a row that moved writes two operations, not the whole table', () => {
  const before = Array.from({ length: 200 }, (_, id) => row(id)),
    after = [...before.slice(0, 70), ...before.slice(71), row(70, 'Changed')];
  assert.deepEqual(entriesOf(before, after), [
    { op: 'delete', table: 'x_item', index: 70 },
    { op: 'insert', table: 'x_item', index: 199, row: row(70, 'Changed') },
  ]);
  const toFront = [before[150], ...before.slice(0, 150), ...before.slice(151)];
  assert.deepEqual(
    entriesOf(before, toFront).map(({ op, index }) => [op, index]),
    [
      ['delete', 150],
      ['insert', 0],
    ],
  );
});

test('generated moves, edits, repeated and missing keys replay to the same rows', () => {
  let seed = 7;
  const next = (limit) => (seed = (seed * 48271) % 2147483647) % limit;
  for (let round = 0; round < 400; round++) {
    const before = Array.from({ length: next(12) }, (_, id) => row(next(5) ? id : next(4) ? next(6) : undefined));
    const after = structuredClone(before);
    for (let step = next(6); step > 0; step--) {
      const at = next(after.length + 1);
      if (next(3) === 0) after.splice(at, 0, row(next(20), `New ${round}`));
      else if (next(2) && after[at]) after[at] = { ...after[at], x_name: `Edited ${round}` };
      else after.splice(next(after.length + 1), 0, ...after.splice(at, 1));
    }
    const entries = entriesOf(before, after);
    assert.deepEqual(replay(before, entries), after, `round ${round}`);
    assert.ok(entries.length <= after.length + 1, `round ${round}`);
  }
});
