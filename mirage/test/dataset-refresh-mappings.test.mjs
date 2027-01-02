// @test-kind contract: a refresh is accepted when a new state with the same datasets in the same order is, and leaves the keys, mappings and rows of that state (mirage/docs/data-packs.md, "Changed packs and kept state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyStartupDatasets, refreshDataset, refreshDatasets } from '../lib/data-generation.mjs';
import { applySolutionData } from '../lib/solution-data.mjs';
import { datasetSequence } from './support/dataset-sequence.mjs';
import { recordId } from './support/hosted-site.mjs';

const TABLE = 'x_item';
const GUESS = `${TABLE}id`;
const text = (maxLength) => ({ dataverseType: 'nvarchar', ...(maxLength ? { maxLength } : {}) });
const mapping = (idColumn, more) => ({ entitySet: 'x_items', ...(idColumn ? { idColumn } : {}), ...more });
const body = (mapped, rows) => ({
  mappings: mapped ? { [TABLE]: mapped } : {},
  tables: rows ? { [TABLE]: rows } : {},
});
const rowOf = (number, keys) => ({
  ...Object.fromEntries(keys.map((key) => [key, recordId(number)])),
  x_name: `Row ${number}`,
});
/** What a dataset can say about the table. `n` is the number of its own row, and row 9 is in every one of them. */
const contents = (n) => {
  const rows = (...keys) => [rowOf(n, keys), rowOf(9, keys)];
  return {
    nothing: body(),
    'a key': body(mapping('x_aid'), []),
    'a key and rows': body(mapping('x_aid'), rows('x_aid')),
    'another key': body(mapping('x_bid'), []),
    'another key and rows': body(mapping('x_bid'), rows('x_bid')),
    'another key and rows with both': body(mapping('x_bid'), rows('x_aid', 'x_bid')),
    'no key, rows by the guess': body(mapping(null, { nameColumn: 'x_label' }), rows(GUESS)),
    'no key, rows by the first': body(mapping(null), rows('x_aid')),
    'only rows': body(null, rows(GUESS)),
    'only rows by the first': body(null, rows('x_aid')),
    'another entity set': body(mapping('x_aid', { entitySet: 'x_others' }), rows('x_aid')),
    'no entity set': body({ idColumn: 'x_aid' }, rows('x_aid')),
    'short columns': body(mapping('x_aid', { fields: { x_name: text(3) } }), []),
    'long columns': body(mapping('x_aid', { nameColumn: 'x_name', fields: { x_name: text(90) } }), rows('x_aid')),
  };
};

/** The mappings of a Solution, which leaves the key open or states it. */
const solution = (idColumnSource) => ({
  [TABLE]: {
    entitySet: 'x_itemses',
    entitySetSource: 'pluralized',
    idColumn: idColumnSource === 'solution' ? 'x_aid' : GUESS,
    idColumnSource,
    idColumnInferred: idColumnSource !== 'solution',
    entitySetInferred: true,
    inferred: true,
    relationships: { x_owner: { entity: 'x_owner' } },
    metadataSources: ['Entity.xml'],
  },
});
const SOLUTIONS = {
  'a Solution that leaves the key open': solution('convention'),
  'a Solution that states the key': solution('solution'),
};
/** What the state has before the datasets. */
const BENEATH = {
  'an empty state': {},
  'a mapping with a row': body(mapping('x_aid', { nameColumn: 'x_first' }), [rowOf(8, ['x_aid'])]),
  'a mapping without a key': body(mapping(null, { nameColumn: 'x_first' }), []),
  'a row alone': body(null, [rowOf(9, [GUESS])]),
};
const stateOf = (beneath) => ({ mappings: {}, tables: {}, permissions: [], plugins: [], ...structuredClone(beneath) });
const itemOf = (id) => ({ id, profile: id, pack: 'contoso', counts: {} });
const sourcesOf = (datasets, metadata) => ({ packs: [{ id: 'contoso', datasets }], library: {}, metadata });
const sortText = (row) => JSON.stringify(Object.entries(row).toSorted(([a], [b]) => (a < b ? -1 : 1)));
/** The state that `run` leaves, or the code of its refusal. */
async function result(run, beneath = {}) {
  const state = stateOf(beneath);
  try {
    await run(state);
  } catch (error) {
    assert.match(error.code ?? '', /^(DATASET_|DuplicateRecord)/, error.stack);
    return { code: error.code, message: error.message };
  }
  const { provenance } = state;
  const lists = ['mappings', 'keys', 'mapped'];
  // By row, as the same columns in another order are one group more.
  const claims = (text) =>
    (text ? JSON.parse(text) : [])
      .flatMap(([added, patched, keys]) => keys.split('\n').map((key) => [key, added?.toSorted(), patched?.toSorted()]))
      .toSorted(([a], [b]) => (a < b ? -1 : 1));
  return {
    mappings: state.mappings,
    rows: (state.tables[TABLE] ?? []).toSorted((a, b) => (sortText(a) < sortText(b) ? -1 : 1)),
    over: provenance.datasetMappingsOver,
    said: Object.entries(provenance.datasetSliceDetails).map(([id, { added }]) => [
      id,
      lists.map((name) => added[name]),
      claims(added.supplied[TABLE]),
    ]),
  };
}

/** Every change of what the dataset `a` says beside `b`: the pairs for which a refresh and a new state differ. */
async function compareAll(order, beneath, metadata) {
  const items = order.map(itemOf);
  const ours = contents(1);
  const found = { differing: [], accepted: 0, refused: 0 };
  const start = (datasets, then) =>
    result(async (state) => {
      await applyStartupDatasets(state, items, sourcesOf(datasets, metadata));
      await then?.(state);
    }, beneath);
  const compare = async (label, former, next, b) => {
    const fresh = await start({ a: next, b });
    const kept = await start({ a: former, b }, (state) =>
      refreshDataset(state, itemOf('a'), sourcesOf({ a: next, b }, metadata)),
    );
    if (fresh.code && kept.code) found.refused++;
    else if (isDeepStrictEqual(kept, fresh)) found.accepted++;
    else found.differing.push({ label, fresh, kept });
  };
  for (const [otherName, other] of Object.entries(contents(2)))
    for (const [formerName, former] of Object.entries(ours)) {
      if ((await start({ a: former, b: other })).code) continue;
      for (const [nextName, next] of Object.entries(ours))
        await compare(`${formerName} -> ${nextName}, beside ${otherName}`, former, next, other);
    }
  return found;
}

for (const order of [
  ['a', 'b'],
  ['b', 'a'],
])
  for (const [name, beneath, metadata] of [
    ...Object.entries(BENEATH),
    ...Object.entries(SOLUTIONS).map(([name, mappings]) => [name, { mappings }, { mappings }]),
  ])
    test(`every change of what a dataset says about a table is taken as by a new state: ${order}, over ${name}`, async () => {
      const { differing, accepted, refused } = await compareAll(order, beneath, metadata);
      assert.deepEqual(differing, []);
      assert.ok(accepted > 20 && refused > 10, `${accepted} accepted, ${refused} refused`);
    });

for (const order of [
  ['a', 'b'],
  ['b', 'a'],
])
  test(`a refresh can change the entity set of its own dataset, but not to another one than a second dataset states: ${order}`, async () => {
    const items = order.map(itemOf);
    const named = (entitySet) => body({ idColumn: 'x_aid', ...(entitySet ? { entitySet } : {}) }, []);
    const refreshed = async (former, next, b) => {
      const fresh = await result((state) => applyStartupDatasets(state, items, sourcesOf({ a: next, b })));
      const kept = await result(async (state) => {
        await applyStartupDatasets(state, items, sourcesOf({ a: former, b }));
        await refreshDataset(state, itemOf('a'), sourcesOf({ a: next, b }));
      });
      assert.deepEqual(kept, fresh);
      return kept;
    };
    const alone = await refreshed(named('x_items'), named('x_others'), named());
    assert.equal(alone.mappings[TABLE].entitySet, 'x_others');
    const refused = await refreshed(named('x_items'), named('x_others'), named('x_items'));
    assert.equal(refused.code, 'DATASET_ENTITY_SET_CONFLICT');
  });

const STATES = {
  ...solution('solution')[TABLE],
  entitySet: 'x_items',
  entitySetSource: 'solution',
  entitySetInferred: false,
  inferred: false,
};
const imported = (mappings) => ({ roots: [], mappings, relationships: [], schema: { tables: {} }, diagnostics: [] });
const says = (entitySet, idColumn) =>
  body({ ...(entitySet ? { entitySet } : {}), ...(idColumn ? { idColumn } : {}) }, []);
const SET = says('x_items', 'x_aid');
const NEW_SET = says('x_others', 'x_aid');
const KEYED = says(undefined, 'x_aid');
const NEW_KEY = says(undefined, 'x_bid');
const BY_SOLUTION = 'the Solution metadata states';
/** What `a` says before and after its refresh, who else describes the table, and who is refused (none: the refresh passes). */
const STATEMENTS = {
  'nobody else states the set': { change: [SET, NEW_SET] },
  'a later dataset states the former set': { change: [SET, NEW_SET], b: SET, refused: ["'a'", "'b' states 'x_items'"] },
  'an earlier dataset states the former set': {
    change: [SET, NEW_SET],
    b: SET,
    order: ['b', 'a'],
    refused: ["'b' states 'x_items'", "'a'"],
  },
  'a Solution that came later states the former set': {
    change: [SET, NEW_SET],
    metadata: { [TABLE]: STATES },
    isLate: true,
    refused: [`${BY_SOLUTION} 'x_items'`, "'a'"],
  },
  'a Solution that came first states the former set': {
    change: [SET, NEW_SET],
    metadata: { [TABLE]: STATES },
    refused: [`${BY_SOLUTION} 'x_items'`, "'a'"],
  },
  'a Solution and a later dataset state the former set': {
    change: [SET, NEW_SET],
    b: SET,
    metadata: { [TABLE]: STATES },
    refused: [`${BY_SOLUTION} 'x_items'`, "'a'"],
  },
  'a Solution leaves the set open': {
    change: [says('x_items'), says('x_others')],
    metadata: solution('convention'),
  },
  'a later dataset states the former key': {
    change: [KEYED, NEW_KEY],
    b: KEYED,
    refused: ["'a'", "'b' states 'x_aid'"],
  },
  'a Solution that came first states the former key': {
    change: [KEYED, NEW_KEY],
    metadata: { [TABLE]: STATES },
    refused: [`${BY_SOLUTION} 'x_aid'`, "'a'"],
  },
};
for (const [what, { change, b, metadata, isLate, order = ['a', 'b'], refused }] of Object.entries(STATEMENTS))
  test(`a refresh to another statement gives the verdict and the message of a new state: ${what}`, async () => {
    const [former, next] = change;
    const items = order.filter((id) => id === 'a' || b).map(itemOf);
    const given = (state) => (metadata ? applySolutionData(state, imported(metadata)) : state);
    const bodies = (a) => ({ a, ...(b ? { b } : {}) });
    // The result is that of the state that `run` answers.
    const verdictOf = (run) =>
      result(async (state) => {
        Object.assign(state, await run(structuredClone(state)));
      });
    const fresh = await verdictOf(async (empty) => {
      const state = given(empty);
      await applyStartupDatasets(state, items, sourcesOf(bodies(next), metadata && { mappings: metadata }));
      return state;
    });
    const kept = await verdictOf(async (empty) => {
      let state = isLate ? empty : given(empty);
      await applyStartupDatasets(
        state,
        items,
        sourcesOf(bodies(former), metadata && !isLate ? { mappings: metadata } : undefined),
      );
      if (isLate) state = given(state);
      await refreshDataset(state, itemOf('a'), sourcesOf(bodies(next), metadata && { mappings: metadata }));
      return state;
    });
    assert.deepEqual(kept, fresh);
    assert.equal(Boolean(kept.code), Boolean(refused), kept.message);
    if (!refused) return;
    const places = refused.map((text) => kept.message.indexOf(text));
    assert.ok(places[0] >= 0 && places[1] > places[0], kept.message);
  });

test('two datasets that are refreshed together can state a new key together', async () => {
  const items = ['a', 'b'].map(itemOf);
  const former = { a: contents(1)['a key and rows'], b: contents(2)['a key and rows'] };
  const next = { a: contents(1)['another key and rows'], b: contents(2)['another key and rows'] };
  const fresh = await result((state) => applyStartupDatasets(state, items, sourcesOf(next)));
  for (const asked of [items, items.toReversed()]) {
    const kept = await result(async (state) => {
      await applyStartupDatasets(state, items, sourcesOf(former));
      const reports = await refreshDatasets(state, asked, sourcesOf(next));
      assert.deepEqual(
        reports.map(({ id }) => id),
        asked.map(({ id }) => id),
      );
    });
    assert.deepEqual(kept, fresh);
  }
});

// @test-kind contract: the order of the profile decides which mapping each dataset sees, also on a kept state.
test('a dataset inserted or moved before another supplies the first name and column limits', async () => {
  const described = (nameColumn, length, value) =>
    body(mapping(GUESS, { nameColumn, fields: { x_name: text(length) } }), [{ [GUESS]: recordId(1), x_name: value }]);
  const start = async (value, ...orders) => {
    const sources = sourcesOf({ a: described('x_name', 20, value), b: described('x_label', 3, 'ok') });
    const state = stateOf();
    for (const order of orders) await applyStartupDatasets(state, order.map(itemOf), sources);
    const { datasetSlices, datasetSliceDetails } = state.provenance;
    return {
      mapping: state.mappings[TABLE],
      rows: state.tables[TABLE],
      owners: datasetSlices.filter((id) => datasetSliceDetails[id].added.mappings?.includes(TABLE)),
    };
  };
  const ab = ['a', 'b'];
  const ba = ['b', 'a'];
  assert.deepEqual(await start('long name', ['b'], ab), await start('long name', ab));
  assert.deepEqual(await start('one', ab, ba), await start('one', ba));
  for (const orders of [[ba], [ab, ba], [['a'], ba]])
    await assert.rejects(start('long name', ...orders), { code: 'DATASET_SCHEMA_VIOLATION' });
});

// @test-kind contract: a dataset that only supplies rows sees the mappings of the ones before it, even after reordering.
test('moving rows across a mapping that stays in place checks the rows against that mapping', async () => {
  const sources = sourcesOf({
    a: contents(1)['only rows'],
    b: body(mapping(GUESS, { fields: { x_name: text(3) } })),
    c: body(),
  });
  const state = stateOf();
  const order = ['a', 'b', 'c'].map(itemOf);
  await applyStartupDatasets(state, order, sources);
  for (const input of [stateOf(), state])
    await assert.rejects(applyStartupDatasets(input, order.toReversed(), sources), {
      code: 'DATASET_SCHEMA_VIOLATION',
    });
});

// @test-kind contract: a guessed key becomes an ordinary supplied column when a later dataset states the key.
test('moving a dataset before rows that used the guessed key does not keep their hidden columns', async () => {
  const sources = sourcesOf({
    a: body(mapping('x_aid'), [rowOf(1, ['x_aid'])]),
    b: body(null, [rowOf(1, [GUESS, 'x_aid'])]),
  });
  const state = stateOf();
  const order = ['a', 'b'].map(itemOf);
  await applyStartupDatasets(state, order.toReversed(), sources);
  await applyStartupDatasets(state, order, sources);
  assert.deepEqual(state.tables[TABLE], [rowOf(1, ['x_aid'])]);
  await applyStartupDatasets(state, order.toReversed(), sources);
  assert.deepEqual(state.tables[TABLE], [rowOf(1, [GUESS, 'x_aid'])]);
});

test('a refresh that changes a mapping keeps the columns that the metadata API added and the state of an index', async () => {
  const key = { name: 'x_code', attributes: ['x_code'] };
  const described = (nameColumn) => body(mapping('x_aid', { nameColumn, alternateKeys: [key] }), []);
  const state = stateOf();
  await applyStartupDatasets(state, [itemOf('a')], sourcesOf({ a: described('x_name') }));
  state.dataverse = { customColumns: { [TABLE]: { x_added: text(20) } } };
  state.mappings[TABLE].fields = { x_added: text(20) };
  state.mappings[TABLE].alternateKeys[0].indexStatus = 'Failed';
  await refreshDataset(state, itemOf('a'), sourcesOf({ a: described('x_label') }));
  const { nameColumn, fields, alternateKeys } = state.mappings[TABLE];
  assert.deepEqual([nameColumn, fields], ['x_label', { x_added: text(20) }]);
  assert.deepEqual(alternateKeys, [{ ...key, indexStatus: 'Failed' }]);
});

const A = { id: 'a' };
const B = { id: 'b' };
const ownBody = (content) => ({ own: content });
const sequenceOf = (t, data) => datasetSequence(t, data, { others: [TABLE] });
const conflict = { code: 'DATASET_KEY_CONFLICT' };

for (const profile of [
  [A, B],
  [B, A],
])
  test(`a refused refresh leaves the state file as it was, in the order ${profile.map(({ id }) => id)}`, async (t) => {
    const data = { a: ownBody(contents(1)['a key and rows']), b: ownBody(contents(2)['a key']) };
    const sequence = await sequenceOf(t, data);
    await sequence.start(profile);
    const file = path.join(sequence.root, 'state.json');
    const stored = await fs.readFile(file);
    data.a = ownBody(contents(1)['another key and rows']);
    await assert.rejects(sequence.fresh(profile), conflict);
    await assert.rejects(sequence.start(profile, { refresh: ['a'] }), conflict);
    assert.ok(stored.equals(await fs.readFile(file)));
    const answer = await sequence.start(profile, { work: (app) => app.call('/datasets/a/refresh', 'POST', {}) });
    assert.equal(answer.status, 422);
    assert.equal(sequence.kept.others[TABLE].mapping.idColumn, 'x_aid');
  });

test('a dataset that drops a table in a refresh and then goes leaves no key for the next one', async (t) => {
  const T = { id: 'a', temporary: true };
  const data = { a: ownBody(contents(1)['a key']), b: ownBody(contents(2)['another key and rows']) };
  const sequence = await sequenceOf(t, data);
  await sequence.start([T]);
  data.a = ownBody(contents(1).nothing);
  await sequence.start([T], { refresh: ['a'] });
  await sequence.assertAsNew([T], 'refreshed');
  assert.equal(sequence.kept.others[TABLE].mapping, undefined);
  await sequence.start([]);
  await sequence.start([B]);
  await sequence.assertAsNew([B], 'the next dataset');
});

test('a row of a person keeps the key that a refreshed dataset no longer states', async (t) => {
  const data = { a: ownBody(contents(1)['a key and rows']), b: ownBody(contents(2)['another key and rows']) };
  const sequence = await sequenceOf(t, data);
  await sequence.start([A], {
    work: (app) => app.store.create(TABLE, { x_aid: recordId(7), x_name: 'Mine' }, { admin: true }),
  });
  data.a = ownBody(contents(1).nothing);
  await sequence.start([A], { refresh: ['a'] });
  assert.deepEqual(
    sequence.kept.others[TABLE].rows.map((row) => [row.x_aid, row.x_name]),
    [[recordId(7), 'Mine']],
  );
  assert.equal(sequence.kept.others[TABLE].mapping.idColumn, 'x_aid');
  await assert.rejects(sequence.start([A, B]), conflict);
  await sequence.start([A], { work: (app) => app.store.remove(TABLE, recordId(7), { admin: true }) });
  await sequence.start([A, B]);
  await sequence.assertAsNew([A, B], 'the row is gone');
});

const noted = (number, name) => ({ number, name });
/** A dataset file with the rows `{ number, name }`, stored by `key`. */
const fileBody = (key, rows, more = {}) =>
  ownBody(
    body(
      mapping(key),
      rows.map(({ number, name }) => ({ [key]: recordId(number), x_name: name, ...more })),
    ),
  );
for (const key of ['x_aid', 'x_bid'])
  test(`a refresh of dataset files keeps the columns that only the project added, with the key ${key} after x_aid`, async (t) => {
    const F = { id: 'f', file: true };
    const G = { id: 'g', file: true };
    const data = { f: fileBody('x_aid', [noted(1, 'F'), noted(2, 'F')]), g: fileBody('x_aid', [noted(1, 'G')]) };
    const sequence = await sequenceOf(t, data);
    await sequence.start([F, G], {
      async work(app) {
        for (const number of [1, 2])
          await app.store.update(
            TABLE,
            recordId(number),
            { x_note: `Mine ${number}`, x_rank: 'Mine', x_name: 'Edited' },
            { admin: true },
          );
      },
    });
    data.f = fileBody(key, [noted(1, 'New F'), noted(2, 'New F'), noted(3, 'New F')], { x_rank: 'File' });
    data.g = fileBody(key, [noted(1, 'New G')]);
    await sequence.start([F, G], { refresh: ['f', 'g'] });
    const values = () =>
      sequence.kept.others[TABLE].rows
        .map((row) => [
          Number(row[key].slice(-12)),
          row.x_name,
          row.x_rank,
          row.x_note,
          Object.keys(row).filter((name) => name !== 'modifiedon').length,
        ])
        .toSorted(([a], [b]) => a - b);
    const expected = [
      [1, 'New G', 'File', 'Mine 1', 4],
      [2, 'New F', 'File', 'Mine 2', 4],
      [3, 'New F', 'File', undefined, 3],
    ];
    assert.deepEqual(values(), expected);
    await sequence.start([F, G]);
    assert.deepEqual(values(), expected, 'the next start');
    data.f = fileBody(key, [noted(1, 'Last')]);
    await sequence.start([F, G], { refresh: ['f'] });
    assert.deepEqual(values(), [[1, 'New G', undefined, 'Mine 1', 3]], 'a later refresh');
  });
