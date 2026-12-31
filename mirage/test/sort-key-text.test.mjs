// @test-kind contract: a text sort key keeps the text it compares as; it compares as a key that reads its text each time, under every collation and however often it is compared, a kept text never shows in what a key is written as, and a sorted read keeps its order and its tie-breaks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { compareSortKeys, makeSortKey } from '../lib/dataverse-values.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';

const text = { dataverseType: 'nvarchar' };
const TEXTS = [
  'alpha',
  'Alpha',
  'ALPHA ',
  'alpha  ',
  ' alpha',
  'alpha\t',
  'álpha',
  'Älpha',
  'alphа',
  'co-op',
  'coop',
  'co-op ',
  "o'brien",
  'obrien',
  'o-brien',
  "o'-brien",
  'o_brien',
  'O Brien',
  '-',
  "'",
  "-'",
  '',
  ' ',
  '   ',
  'b1',
  'B10',
  'b2',
  '10',
  '9',
  'straße',
  'strasse',
  'İstanbul',
  'istanbul',
  'æther',
  'aether',
  'résumé',
  'resume',
  'Zed',
  'zed-',
  'zed',
];
const COLLATIONS = [undefined, 'CI_AI', 'CI_AS', 'CS_AS', 'Latin1_General_CI_AI', 'Latin1_General_CS_AS'];

// The comparison this replaces, written out: both texts without their trailing spaces, as a word sort and then as written.
function plainTextOrder(a, b, collation = 'CI_AI') {
  const trimmed = (value) => {
    let end = value.length;
    while (end > 0 && value[end - 1] === ' ') end -= 1;
    return value.slice(0, end);
  };
  const word = (value) => value.replace(/[-']/g, '');
  const collator = new Intl.Collator('en', { sensitivity: /_?AS$/i.test(collation) ? 'accent' : 'base' });
  const [x, y] = [trimmed(a), trimmed(b)];
  return collator.compare(word(x), word(y)) || (word(x) === x && word(y) === y ? 0 : collator.compare(x, y));
}
const key = (value) => makeSortKey(value, { definition: text });

test('a text key compares as its text read each time, kept or new, under every collation', () => {
  let compared = 0;
  for (const collation of COLLATIONS) {
    // The same keys are compared again and again, under one collation after another.
    const kept = TEXTS.map(key);
    for (const pass of [1, 2])
      for (let i = 0; i < TEXTS.length; i++)
        for (let j = 0; j < TEXTS.length; j++) {
          const expected = Math.sign(plainTextOrder(TEXTS[i], TEXTS[j], collation));
          const label = `${collation} pass ${pass}: ${JSON.stringify(TEXTS[i])} with ${JSON.stringify(TEXTS[j])}`;
          assert.equal(Math.sign(compareSortKeys(kept[i], kept[j], collation)), expected, label);
          assert.equal(Math.sign(compareSortKeys(key(TEXTS[i]), key(TEXTS[j]), collation)), expected, label);
          // A key that was compared under another collation compares under this one.
          assert.equal(Math.sign(compareSortKeys(kept[i], key(TEXTS[j]), collation)), expected, label);
          compared++;
        }
  }
  assert.ok(compared > 15_000, `${compared} pairs`);
  // The rules the texts cover: padding, the word sort, the collation.
  assert.equal(compareSortKeys(key('ALPHA '), key('alpha')), 0);
  assert.equal(compareSortKeys(key('alpha\t'), key('alpha')) !== 0, true);
  assert.ok(compareSortKeys(key('co-op'), key('coop')) !== 0);
  assert.ok(compareSortKeys(key('o-'), key('o_')) < 0);
  assert.equal(compareSortKeys(key('álpha'), key('alpha'), 'CI_AI'), 0);
  assert.ok(compareSortKeys(key('álpha'), key('alpha'), 'CS_AS') !== 0);
});

test('a sort of kept keys gives the order of a sort that reads each text, ties in their first order', () => {
  for (const collation of COLLATIONS) {
    const rows = [...TEXTS, ...TEXTS.toReversed(), ...TEXTS].map((value, index) => ({ value, index }));
    const expected = rows.toSorted((a, b) => plainTextOrder(a.value, b.value, collation));
    const keyed = rows.map((row) => ({ row, key: key(row.value) }));
    for (const descending of [false, true]) {
      const order = (compare) => (descending ? (a, b) => -compare(a, b) : compare);
      const sorted = keyed.toSorted(order((a, b) => compareSortKeys(a.key, b.key, collation))).map(({ row }) => row);
      const plain = descending ? rows.toSorted(order((a, b) => plainTextOrder(a.value, b.value, collation))) : expected;
      assert.deepEqual(sorted, plain, `${collation} ${descending ? 'descending' : 'ascending'}`);
    }
  }
});

test('the kept text is no part of a key as it is written, copied or frozen', () => {
  const [a, b] = [key('co-op '), key('Coop')];
  const before = [JSON.stringify(a), Object.keys(a), Object.getOwnPropertyNames(a)];
  const order = compareSortKeys(a, b);
  assert.deepEqual([JSON.stringify(a), Object.keys(a), Object.getOwnPropertyNames(a)], before);
  assert.equal(JSON.stringify(a), '{"t":"s","v":"co-op "}');
  assert.deepEqual(structuredClone(a), { t: 's', v: 'co-op ' });
  assert.deepEqual(JSON.parse(JSON.stringify(a)), { t: 's', v: 'co-op ' });
  // A key read back from a cookie, and one that cannot take the kept text, compare the same.
  assert.equal(compareSortKeys(JSON.parse(JSON.stringify(a)), structuredClone(b)), order);
  assert.equal(compareSortKeys(a, structuredClone(b)), order);
  assert.equal(compareSortKeys(JSON.parse(JSON.stringify(a)), b), order);
  assert.equal(compareSortKeys(Object.freeze({ t: 's', v: 'co-op ' }), Object.freeze({ t: 's', v: 'Coop' })), order);
  assert.equal(compareSortKeys(Object.freeze({ t: 's', v: 'co-op ' }), Object.freeze({ t: 's', v: 'Coop' })), order);
  // Keys of other kinds and no key at all compare as before.
  assert.equal(compareSortKeys(null, a), -1);
  assert.equal(compareSortKeys(a, null), 1);
  assert.equal(compareSortKeys(makeSortKey(2, {}), makeSortKey(10, {})), -1);
  assert.equal(compareSortKeys(makeSortKey(2, {}), a), -1);
});

const id = (n) => `00000001-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Stored out of key order; names that the collation holds equal, that differ by padding, and that the word sort orders.
const NAMES = [
  'coop',
  'álpha',
  'Alpha',
  'alpha ',
  'ALPHA',
  'alpha  ',
  null,
  'b1',
  'B10',
  'co-op',
  'Zed',
  null,
  'co-op ',
];
const THINGS = NAMES.map((name, index) => ({ thingid: id(((index * 5) % NAMES.length) + 1), name, qty: index % 2 }));
const store = (collation) =>
  new DataStore({
    state: {
      mappings: {
        thing: {
          entitySet: 'things',
          idColumn: 'thingid',
          nameColumn: 'name',
          fields: { name: text, qty: { dataverseType: 'int' } },
        },
      },
      tables: { thing: THINGS.map((row) => ({ ...row })) },
      settings: { permissionMode: 'permissive', ...(collation ? { collation } : {}) },
    },
    clock: fixedClock(Date.parse('2026-06-15T12:00:00Z')),
  }).init();
const stored = (a, b) => THINGS.indexOf(a) - THINGS.indexOf(b);
const byKey = (a, b) => (a.thingid < b.thingid ? -1 : 1);
// Rows without a name first, then by name. A descending order turns the names; `tie` orders the rows of equal names.
const ordered = (collation, descending, tie) =>
  THINGS.toSorted((a, b) => {
    const [x, y] = [a.name, b.name];
    const names = x == null || y == null ? (x == null ? (y == null ? 0 : -1) : 1) : plainTextOrder(x, y, collation);
    return names * (descending ? -1 : 1) || tie(a, b);
  }).map((row) => row.thingid);

test('an ordered read gives its rows in the order of the texts, rows of equal text in their order of before', async () => {
  for (const collation of [undefined, 'CS_AS']) {
    const s = await store(collation);
    for (const descending of [false, true]) {
      const direction = descending ? ' desc' : '';
      // A collection read keeps rows of equal names as stored.
      const listed = await s.query('thing', { $select: 'thingid,name', $orderby: `name${direction}` }, { admin: true });
      assert.deepEqual(
        listed.value.map((row) => row.thingid),
        ordered(collation, descending, stored),
        `OData ${collation}${direction}`,
      );
      // A FetchXML read orders them by key.
      const fetched = s.fetchXml(
        `<fetch><entity name="thing"><attribute name="name"/><order attribute="name" descending="${descending}"/></entity></fetch>`,
      );
      assert.deepEqual(
        fetched.entities.map((row) => row.thingid),
        ordered(collation, descending, byKey),
        `FetchXML ${collation}${direction}`,
      );
    }
    // A second order decides between equal names before the tie-break does.
    const second = await s.query('thing', { $select: 'thingid,name', $orderby: 'name,qty desc' }, { admin: true });
    assert.deepEqual(
      second.value.map((row) => row.thingid),
      ordered(collation, false, (a, b) => b.qty - a.qty || stored(a, b)),
      `two orders ${collation}`,
    );
  }
  // The fixture has rows that only the tie-break orders, and rows that only the collation tells apart.
  assert.notDeepEqual(ordered(undefined, false, stored), ordered(undefined, false, byKey));
  assert.notDeepEqual(ordered(undefined, false, stored), ordered('CS_AS', false, stored));
});
