// @test-kind contract: a window aggregate has the value of the same aggregate over the rows of its frame, at a cost that grows with the partition
// The frames that move row by row against a plain recomputation, over generated partitions (fixed seed) and through SQL,
// and the work they do. Invented values only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { movingAggregate, plainAggregate } from '../lib/dataverse-tds-sql-aggregates.mjs';
import { executeBatch } from '../lib/dataverse-tds-sql-eval.mjs';
import { compareValues } from '../lib/dataverse-tds-sql-functions.mjs';

// Whole numbers below n, the same in every run.
function numbers(seed) {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
}

const AGGREGATES = ['COUNT', 'COUNT_BIG', 'MIN', 'MAX', 'SUM', 'AVG', 'STDEV', 'STDEVP', 'VAR', 'VARP', 'CHECKSUM_AGG'];
const SUMS = AGGREGATES.slice(4, 10);
const decimal = (next) => {
  const digits = next(4);
  const text = (next(20001) - 10000) / 10 ** digits;
  return { decimal: text.toFixed(digits) };
};
// [name, static type or null, a value, the aggregates that take it].
const COLUMNS = [
  ['int', { type: 'int' }, (next) => next(9) - 4, AGGREGATES],
  ['int at its bounds', { type: 'int' }, (next) => next(2 ** 31) - next(2) * 2 ** 31, AGGREGATES],
  ['bigint', { type: 'bigint' }, (next) => BigInt(next(2 ** 31)) * BigInt(next(2 ** 31)), AGGREGATES.slice(0, 10)],
  ['bit', { type: 'bit' }, (next) => next(2) === 1, AGGREGATES],
  ['decimal of several scales', { type: 'decimal', scale: 1 }, decimal, AGGREGATES.slice(0, 10)],
  ['money', { type: 'money', scale: 4 }, (next) => ({ decimal: (next(99999) / 10000).toFixed(4) }), SUMS],
  ['float with rounded sums', { type: 'float' }, (next) => (next(2001) - 1000) / 7, AGGREGATES.slice(0, 10)],
  ['float far apart', { type: 'float' }, (next) => [1e16, 1, -1e16, 0.1][next(4)], SUMS],
  ['float in quarters', { type: 'float' }, (next) => (next(41) - 20) / 4, SUMS],
  [
    'text that differs in case and spaces',
    { type: 'nvarchar' },
    (next) => ['a', 'A', 'a ', 'B', 'b'][next(5)],
    AGGREGATES.slice(0, 4),
  ],
  ['date', { type: 'datetime' }, (next) => new Date(Date.UTC(2026, 0, 1 + next(5))), AGGREGATES.slice(0, 4)],
  ['int without a static type', null, (next) => next(9), AGGREGATES],
  ['decimal without a static type', null, decimal, SUMS],
  ['float and int without a static type', null, (next) => [0.5, 2.5, 3][next(3)], ['MIN', 'MAX', 'STDEV']],
];

// The type of one value or of the first of several, as the evaluator infers it.
function infer([value]) {
  if (typeof value === 'object') return { type: 'decimal', scale: 0 };
  return { type: Number.isInteger(value) ? 'int' : 'float' };
}
const optionsOf = (type, work = () => {}) => ({
  compare: (a, b) => compareValues(a, b, {}),
  typeOf: () => type,
  infer,
  work,
});
const outcome = (answer) => {
  try {
    return { value: answer() };
  } catch (error) {
    return { number: error.number, message: error.message };
  }
};

// Frames of n values whose ends never move back: a few steps at a time, some without a value.
function framesOf(next, n) {
  const frames = [];
  let from = 0;
  let to = 0;
  while (from < n) {
    from += next(3);
    to = Math.min(n, Math.max(to, from) + next(3));
    if (from < n) frames.push([from, to]);
  }
  return frames;
}

test('an aggregate over moving frames has the value of a plain one over the same values', () => {
  const next = numbers(20261224);
  let compared = 0;
  for (const [column, type, valueOf, names] of COLUMNS)
    for (let round = 0; round < 60; round += 1) {
      const vals = Array.from({ length: 1 + next(14) }, () => valueOf(next));
      const n = vals.length;
      const frameSets = [
        framesOf(next, n),
        vals.map((_, i) => [0, i + 1]),
        vals.map((_, i) => [i, n]),
        vals.map((_, i) => [Math.max(0, i - 2), Math.min(n, i + 2)]),
      ];
      for (const name of names)
        for (const frames of frameSets) {
          const moving = movingAggregate(name, vals, optionsOf(type));
          for (const [from, to] of frames) {
            const plain = outcome(() => plainAggregate(name, vals.slice(from, to), optionsOf(type)));
            const label = `${name} of ${column}, ${from} to ${to} of ${vals.map((value) => value?.decimal ?? String(value))}`;
            assert.deepEqual(
              outcome(() => moving(from, to)),
              plain,
              label,
            );
            compared += 1;
            if (plain.number) break; // the query ends with the error
          }
        }
    }
  assert.ok(compared > 50_000, `${compared} frames`);
});

const FRAMES = [
  ['ROWS', 'UNBOUNDED PRECEDING', 'CURRENT ROW', -Infinity, 0],
  ['ROWS', 'CURRENT ROW', 'UNBOUNDED FOLLOWING', 0, Infinity],
  ['ROWS', '1 PRECEDING', '2 FOLLOWING', -1, 2],
  ['ROWS', '3 PRECEDING', '2 PRECEDING', -3, -2],
  ['ROWS', '2 FOLLOWING', '4 FOLLOWING', 2, 4],
  ['ROWS', '1 PRECEDING', '3 PRECEDING', -1, -3],
  ['ROWS', 'UNBOUNDED PRECEDING', 'UNBOUNDED FOLLOWING', -Infinity, Infinity],
  ['RANGE', 'UNBOUNDED PRECEDING', 'CURRENT ROW', -Infinity, 0],
  ['RANGE', 'CURRENT ROW', 'UNBOUNDED FOLLOWING', 0, Infinity],
  ['RANGE', 'CURRENT ROW', 'CURRENT ROW', 0, 0],
];
const rowsOf = async (sql) => (await executeBatch(sql, { catalog: { tables: new Map() } })).resultSets[0].rows;

test('ROWS and RANGE frames hold the rows they name, with NULL, empty frames and rows that order alike', async () => {
  const next = numbers(7);
  const columns = [
    ['int', () => String(next(50) - 25)],
    ['decimal(9,3)', () => (next(9999) / 1000).toFixed(3)],
    ['float', () => `${next(1000)} / 7e0`],
  ];
  for (let round = 0; round < 9; round += 1) {
    const [type, valueOf] = columns[round % columns.length];
    // [id, partition, key with ties, value]; the rows stand in the order of their partition and key.
    const rows = Array.from({ length: 12 }, (_, id) => [
      id,
      next(2),
      next(4),
      next(4) ? `CAST(${valueOf()} AS ${type})` : `CAST(NULL AS ${type})`,
    ]);
    rows.sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0] - b[0]);
    const table = `(VALUES ${rows.map((row) => `(${row})`)}) AS q(id, g, k, v)`;
    for (const [unit, start, end, first, last] of FRAMES) {
      // With RANGE the key alone orders the rows; with ROWS the ID makes the order one.
      const over = `OVER (PARTITION BY g ORDER BY k${unit === 'ROWS' ? ', id' : ''} ${unit} BETWEEN ${start} AND ${end})`;
      const list = (suffix) =>
        ['COUNT(v)', 'SUM(v)', 'AVG(v)', 'MIN(v)', 'MAX(v)', 'VAR(v)'].map((call) => `${call} ${suffix}`);
      const answered = await rowsOf(`SELECT id, ${list(over)} FROM ${table} ORDER BY g, k, id`);
      for (const [i, row] of rows.entries()) {
        const partition = rows.filter((other) => other[1] === row[1]);
        const at = partition.indexOf(row);
        const inFrame = partition.filter((other, j) => {
          const distance = unit === 'ROWS' ? j - at : other[2] - row[2];
          return unit === 'ROWS'
            ? distance >= first && distance <= last
            : (first === -Infinity || distance >= 0) && (last === Infinity || distance <= 0);
        });
        const ids = inFrame.map((other) => other[0]);
        const [plain] = await rowsOf(`SELECT ${list('')} FROM ${table} WHERE id IN (${ids.length ? ids : -1})`);
        assert.deepEqual(answered[i], [row[0], ...plain], `${over} at ${row[0]} of ${table}`);
      }
    }
  }
});

test('the work of a moving frame grows with the partition, not with its square', () => {
  const next = numbers(3);
  const n = 20_000;
  const shapes = {
    'to the last row': (i) => [i, n],
    'from the first row': (i) => [0, i + 1],
    '1,000 rows on either side': (i) => [Math.max(0, i - 1000), Math.min(n, i + 1001)],
  };
  const columns = [
    [{ type: 'int' }, () => next(1000), AGGREGATES.filter((name) => !/^(?:VAR|STDEV)/.test(name))],
    [{ type: 'decimal', scale: 2 }, () => ({ decimal: (next(9999) / 100).toFixed(2) }), ['SUM', 'AVG', 'MIN', 'MAX']],
    [{ type: 'float' }, () => next(1000) / 4, ['SUM', 'AVG']],
  ];
  const shaped = [(i) => i, (i) => -i]; // the best and the worst order for MIN and MAX
  const runs = columns.flatMap(([type, valueOf, names]) =>
    names.map((name) => [type, name, Array.from({ length: n }, valueOf)]),
  );
  for (const at of shaped)
    for (const name of ['MIN', 'MAX']) runs.push([{ type: 'int' }, name, Array.from({ length: n }, (_, i) => at(i))]);
  for (const [type, name, vals] of runs)
    for (const [shape, frameOf] of Object.entries(shapes)) {
      let steps = 0;
      const moving = movingAggregate(
        name,
        vals,
        optionsOf(type, (count) => (steps += count)),
      );
      for (let i = 0; i < n; i += 1) moving(...frameOf(i));
      assert.ok(steps >= n && steps <= 4 * n, `${name} of ${type.type} ${shape}: ${steps} steps`);
    }
  // A running sum of rounded floats takes one step a row as well: nothing leaves its frames.
  let steps = 0;
  const vals = Array.from({ length: n }, () => next(1000) / 7);
  const moving = movingAggregate(
    'SUM',
    vals,
    optionsOf({ type: 'float' }, (count) => (steps += count)),
  );
  for (let i = 0; i < n; i += 1) moving(0, i + 1);
  assert.equal(steps, n);
});

const MOST_FORMATS = 64; // as many as are kept
// Counts the date formats made until the end of the test.
function countFormats(t) {
  const { DateTimeFormat } = Intl;
  const count = { made: 0 };
  t.mock.method(
    Intl,
    'DateTimeFormat',
    class extends DateTimeFormat {
      constructor(...args) {
        super(...args);
        count.made += 1;
      }
    },
  );
  return count;
}
const DAYS = Array.from({ length: 28 }, (_, i) => `('2026-03-${String(i + 1).padStart(2, '0')}')`);

test('DATENAME makes one format per language and part of a date', async (t) => {
  const count = countFormats(t);
  for (const language of ['Polish', 'Dutch', 'Polish']) {
    const rows = await rowsOf(
      `SET LANGUAGE ${language}; SELECT DATENAME(month, d), DATENAME(weekday, d) FROM (VALUES ${DAYS}) AS q(d)`,
    );
    assert.deepEqual(rows[1], language === 'Dutch' ? ['maart', 'maandag'] : ['marzec', 'poniedziałek']);
  }
  assert.equal(count.made, 4);
});

test('FORMAT makes one format per culture and name, and keeps a limited number of them', async (t) => {
  const count = countFormats(t);
  const format = (pattern, culture) =>
    rowsOf(`SELECT FORMAT(CAST(d AS date), '${pattern}', '${culture}') FROM (VALUES ${DAYS}) AS q(d)`);
  assert.deepEqual((await format('yyyy-MM', 'fr-FR'))[1], ['2026-03']);
  assert.equal(count.made, 0, 'a pattern without names needs none');
  for (let round = 0; round < 2; round += 1) {
    assert.deepEqual((await format('dddd d MMMM yyyy', 'fr-FR'))[1], ['lundi 2 mars 2026']);
    assert.deepEqual((await format('ddd MMM', 'en-US'))[1], ['Mon Mar']);
    assert.deepEqual((await format('d', 'en-US'))[1], ['03/02/2026']);
  }
  assert.equal(count.made, 5);

  // The name of a culture comes from the query: more names than the limit push the first ones out.
  const cultures = Array.from({ length: MOST_FORMATS }, (_, i) => `de-x-c${i}`);
  count.made = 0;
  for (const culture of cultures) assert.deepEqual((await format('MMMM', culture))[1], ['März']);
  assert.equal(count.made, MOST_FORMATS);
  await format('MMMM', cultures[0]);
  assert.equal(count.made, MOST_FORMATS, 'as many as the limit are kept');
  await format('MMMM', 'fr-FR');
  assert.equal(count.made, MOST_FORMATS + 1, 'the one from before is gone');
  await format('MMMM', cultures[0]);
  assert.equal(count.made, MOST_FORMATS + 1, 'the one used last stays');
  await format('MMMM', cultures[1]);
  assert.equal(count.made, MOST_FORMATS + 2, 'the one unused the longest went');

  // A very long name works and is not kept.
  count.made = 0;
  const long = `de-x-${Array.from({ length: 30 }, () => 'contoso').join('-')}`;
  assert.deepEqual((await format('MMMM', long))[1], ['März']);
  assert.equal(count.made, DAYS.length);
  await format('MMMM', cultures[0]);
  assert.equal(count.made, DAYS.length);
});
