// @test-kind contract: Paqvilo's own journal operations for the members of a state section (state-members.mjs); the changed value itself is the oracle
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMember, equalInFile, FileSections } from '../lib/state-members.mjs';
import { random } from './support/generated-transactions.mjs';

const json = (value) => JSON.parse(JSON.stringify(value));
const text = (size) => 'x'.repeat(size);
function replay(before, entries) {
  const state = { part: json(before) };
  for (const entry of json(entries))
    if (entry.op === 'section') state.part = entry.value;
    else applyMember(state, entry);
  return state.part;
}
const changes = (before, after) => new FileSections({ part: before }).changes('part', before, after);

test('a small section is written whole and a large one by the members that changed', () => {
  assert.deepEqual(changes({ a: 1 }, { a: 2 }), [{ op: 'section', key: 'part', value: { a: 2 } }]);
  const before = { big: text(5000), list: [{ id: 1, body: text(5000) }, { id: 2 }], gone: 1, kept: { deep: true } },
    after = json(before);
  after.list[0].id = 3;
  after.list.push({ id: 4 });
  delete after.gone;
  after.added = null;
  assert.deepEqual(changes(before, after), [
    { op: 'remove-member', key: 'part', path: ['gone'] },
    { op: 'member', key: 'part', path: ['list', 0, 'id'], value: 3 },
    { op: 'member', key: 'part', path: ['list', 2], value: { id: 4 } },
    { op: 'member', key: 'part', path: ['added'], value: null },
  ]);
  assert.deepEqual(changes(before, json(before)), []);
});

test('a change members cannot express is written whole: another order, a shorter list, a value with its own JSON form', () => {
  const big = text(5000);
  for (const [before, after] of [
    [
      { a: 1, b: 2, big },
      { b: 2, a: 1, big, c: 3 },
    ],
    [
      { a: 1, big },
      { c: 3, a: 1, big },
    ],
    [
      [1, 2, big],
      [1, big],
    ],
    [{ big }, Object.assign([], { 0: big })],
    [
      { big, a: 1 },
      new (class Invented {
        constructor() {
          Object.assign(this, { big, a: 2 });
        }
      })(),
    ],
  ]) {
    const entries = changes(before, after);
    assert.deepEqual(
      entries.map((entry) => entry.op),
      ['section'],
    );
    assert.equal(JSON.stringify(replay(before, entries)), JSON.stringify(after));
  }
});

test('a member that is undefined is not in the file, so having or lacking it is no change', () => {
  const row = { id: 1, note: undefined, nested: [{ body: text(5000), extra: undefined }] };
  assert.deepEqual(changes(json(row), row), []);
  assert.deepEqual(changes(row, json(row)), []);
  assert.equal(equalInFile({ id: 1, a: undefined }, { id: 1, b: undefined }), true);
  assert.equal(equalInFile({ id: 1, a: null }, { id: 1 }), false);
  assert.equal(equalInFile([1, undefined], [1]), false);
});

test('names of Object.prototype are members like any other', () => {
  const before = JSON.parse(`{"__proto__":{"a":1,"big":"${text(5000)}"},"constructor":{"b":1}}`),
    after = json(before);
  Object.getOwnPropertyDescriptor(after, '__proto__').value.a = 2;
  after.constructor.b = 2;
  const result = replay(before, changes(before, after));
  assert.equal(JSON.stringify(result), JSON.stringify(after));
  assert.equal({}.a, undefined);
});

// A generated JSON value, and a copy of it with a few changes.
function generated(next, depth) {
  const kind = next();
  if (depth === 0 || kind < 0.3) return kind < 0.1 ? null : text(Math.floor(next() * 900));
  const size = Math.floor(next() * 6);
  if (kind < 0.6) return Array.from({ length: size }, () => generated(next, depth - 1));
  return Object.fromEntries(Array.from({ length: size }, (_, n) => [`k${n}`, generated(next, depth - 1)]));
}
function changed(next, value) {
  if (next() < 0.1) return generated(next, 2);
  if (Array.isArray(value)) {
    const items = value.map((item) => (next() < 0.4 ? changed(next, item) : item));
    if (next() < 0.3) items.splice(Math.floor(next() * items.length), 1);
    if (next() < 0.4) items.push(generated(next, 1));
    return items;
  }
  if (!value || typeof value !== 'object') return next() < 0.5 ? value : Math.floor(next() * 10);
  const entries = Object.entries(value)
    .filter(() => next() > 0.1)
    .map(([key, item]) => [key, next() < 0.4 ? changed(next, item) : item]);
  if (next() < 0.4) entries.splice(Math.floor(next() * (entries.length + 1)), 0, [`n${Math.floor(next() * 9)}`, 1]);
  return Object.fromEntries(entries);
}

test('generated changes replay to the same JSON text, also onto a state that shares its values', () => {
  let members = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const next = random(seed * 6151),
      before = { root: generated(next, 5), other: text(4200) };
    const after = changed(next, before),
      entries = changes(before, after);
    members += entries.filter((entry) => entry.op !== 'section').length;
    assert.equal(JSON.stringify(replay(before, entries)), JSON.stringify(after), `seed ${seed}`);
    // A large transaction is replayed beside the verified state and must not change it (state-storage.mjs).
    const shared = { part: json(before) },
      candidate = { ...shared },
      owned = new WeakSet();
    for (const entry of json(entries))
      if (entry.op === 'section') candidate.part = entry.value;
      else applyMember(candidate, entry, owned);
    assert.equal(JSON.stringify(candidate.part), JSON.stringify(after), `seed ${seed}, shared`);
    assert.deepEqual(shared.part, json(before), `seed ${seed}, untouched`);
  }
  assert.ok(members > 100, `${members} member operations`);
});

test('an operation on a member that is not there is a damaged journal, never a prototype write', () => {
  const state = () => ({ part: { list: [1], item: {} } });
  for (const path of [
    [],
    'item',
    ['missing', 'a'],
    ['list', 5],
    ['list', '0'],
    ['constructor', 'prototype', 'a'],
    [{}],
  ])
    assert.throws(() => applyMember(state(), { op: 'member', key: 'part', path, value: 1 }), {
      code: 'StateIntegrity',
    });
  assert.throws(() => applyMember(state(), { op: 'remove-member', key: 'part', path: ['list', 0] }), {
    code: 'StateIntegrity',
  });
  assert.throws(() => applyMember({}, { op: 'member', key: 'part', path: ['a'], value: 1 }), {
    code: 'StateIntegrity',
  });
});

test('changes are made against what the file holds, not against what a transaction began on', () => {
  const held = { a: { value: 1 }, big: text(5000) },
    file = new FileSections({ part: held, tables: {}, mappings: { one: { big: text(5000) } } });
  held.outside = { value: 1 }; // the runtime's own object, changed outside a transaction
  const after = json(held);
  after.outside.value = 2;
  const entries = file.changes('part', held, after);
  assert.deepEqual(entries, [{ op: 'member', key: 'part', path: ['outside'], value: { value: 2 } }]);
  file.apply(entries);
  after.outside.value = 3;
  assert.deepEqual(file.changes('part', null, after), [
    { op: 'member', key: 'part', path: ['outside'], value: { value: 3 } },
  ]);
  // Mappings may hold as much as the tables: no copy is kept, and a changed one is written whole.
  const mappings = { one: { big: text(5000) }, two: { deep: { value: text(5000) } } };
  assert.deepEqual(file.changes('mappings', { one: mappings.one }, mappings), [
    { op: 'member', key: 'mappings', path: ['two'], value: mappings.two },
  ]);
  assert.deepEqual(file.changes('unknown', { a: 1 }, { a: 1 }), [{ op: 'section', key: 'unknown', value: { a: 1 } }]);
});

test('what a transaction left alone is compared with the file once, and a member it changed every time', () => {
  const live = { large: { list: Array.from({ length: 400 }, (_, n) => ({ name: `Row ${n}` })) }, other: { value: 1 } },
    file = new FileSections({ part: json(live), tables: {}, mappings: {} });
  let reads = 0;
  Object.defineProperty(live.large.list[0], 'name', {
    enumerable: true,
    configurable: true,
    get: () => (reads++, 'Row 0'),
  });
  const commit = (began) => {
    const entries = file.changes('part', began, live);
    file.apply(entries);
    return entries;
  };
  let began = { ...live, other: json(live.other) };
  live.other.value = 2;
  assert.deepEqual(commit(began), [{ op: 'member', key: 'part', path: ['other'], value: { value: 2 } }]);
  assert.ok(reads > 0, 'the first commit finds out that the file holds the large member');
  reads = 0;
  began = { ...live, other: json(live.other) };
  live.other.value = 3;
  assert.equal(commit(began).length, 1);
  assert.equal(reads, 0, 'the large member is the object it was found equal to');
  // A transaction that took it began on a copy, so the live object is compared again, although it is the same one.
  began = { ...live, large: json(live.large) };
  live.large.list[1].name = 'Changed';
  assert.deepEqual(commit(began), [
    { op: 'member', key: 'part', path: ['large', 'list', 1], value: { name: 'Changed' } },
  ]);
  live.large.list[1].name = 'Row 1';
  assert.equal(commit({ ...live, large: json({ list: [] }) }).length, 1, 'also back to what it was at first');
});
