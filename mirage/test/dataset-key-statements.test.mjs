// @test-kind contract: a stated entity set or primary key of a table takes the place of one that was guessed from its name, in either order of arrival, and two stated keys or entity sets that differ are refused (mirage/docs/data-packs.md, "The primary key of a table")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applySolutionData } from '../lib/solution-data.mjs';
import { mergeDataset } from '../lib/data-generation.mjs';
import { takeBackMappings } from '../lib/dataset-mappings.mjs';
import { isStated, mergedMapping } from '../lib/mapping-statements.mjs';
import { addReferencedTables } from '../lib/referenced-tables.mjs';
import { addStartTables } from '../lib/described-start.mjs';
import { resolvePreset } from '../lib/presets.mjs';
import { datasetSequence } from './support/dataset-sequence.mjs';
import { recordId } from './support/hosted-site.mjs';

// A link table whose name is a plural, as some of the platform's are: its key is not `<table>id`.
const LINK = 'x_itemgroups';
const KEY = 'x_itemgroupid';
const GUESS = `${LINK}id`;
const STATED = { entitySet: 'x_itemgroupset', idColumn: KEY, nameColumn: 'x_label' };
const row = (number, key = KEY) => ({
  [key]: recordId(number),
  x_itemid: recordId(number + 50),
  x_label: `L${number}`,
});
const own = (mapping, rows) => ({ own: { mappings: mapping ? { [LINK]: mapping } : {}, tables: { [LINK]: rows } } });
const TEMPLATES = {
  'a linked table of {% fetchxml %}': `{% fetchxml rows %}<fetch><entity name="contact"><link-entity name="${LINK}" from="x_itemid" to="contactid" intersect="true"><attribute name="x_label"/></link-entity></entity></fetch>{% endfetchxml %}`,
  'the table of {% fetchxml %}': `{% fetchxml rows %}<fetch><entity name="${LINK}"><attribute name="x_label"/></entity></fetch>{% endfetchxml %}`,
};
const TEMPLATE = TEMPLATES['a linked table of {% fetchxml %}'];

async function writeTemplate({ root }, source) {
  const folder = path.join(root, 'portal', 'web-templates', 'links');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(
    path.join(folder, 'Links.webtemplate.yml'),
    `adx_webtemplateid: ${recordId(900)}\nadx_name: Links\n`,
  );
  await fs.writeFile(path.join(folder, 'Links.webtemplate.source.html'), source);
}
const linkSequence = (t, data) => datasetSequence(t, data, { others: [LINK] });
const conflict =
  (...texts) =>
  (error) => {
    assert.equal(error.code, 'DATASET_KEY_CONFLICT', error.message);
    for (const text of texts) assert.ok(error.message.includes(text), `${text} in: ${error.message}`);
    return true;
  };
const D = { id: 'd' };

for (const [form, template] of Object.entries(TEMPLATES))
  for (const file of [false, true]) {
    const item = { ...D, file };
    const kind = file ? 'a file' : 'a pack';
    test(`${kind} states the key of ${form}, whichever comes first`, async (t) => {
      const named = await linkSequence(t, { d: own(STATED, [row(1)]) });
      await writeTemplate(named, template);
      await named.start([item]);
      assert.deepEqual(named.kept.others[LINK], { mapping: { ...STATED, relationships: {} }, rows: [row(1)] });
      await named.start([item]);
      await named.assertAsNew([item], 'restarted');

      // The table is in the kept state before a dataset states it.
      const earlier = await linkSequence(t, { d: own(STATED, [row(1)]) });
      await writeTemplate(earlier, template);
      await earlier.start([]);
      assert.equal(earlier.kept.others[LINK].mapping.idColumn, GUESS);
      await earlier.start([item]);
      await earlier.assertAsNew([item], 'the name first');

      const later = await linkSequence(t, { d: own(STATED, [row(1)]) });
      await later.start([item]);
      await writeTemplate(later, template);
      await later.start([item]);
      assert.equal(later.kept.others[LINK].mapping.idColumn, KEY);
      assert.deepEqual(later.kept.others[LINK].rows, [row(1)]);
    });
  }

test('applyDataset() on a running site gives the table what a start gives it', async (t) => {
  const data = { d: own(STATED, [row(1)]) };
  const sequence = await linkSequence(t, data);
  await writeTemplate(sequence, TEMPLATE);
  const { mappings, tables } = data.d.own;
  await sequence.start([], { work: (app) => app.applyDataset({ mappings, tables }, { id: 'given' }) });
  assert.deepEqual(sequence.kept.others, (await sequence.fresh([D])).others);
  const other = { mappings: { [LINK]: { idColumn: 'x_otherid' } } };
  await sequence.start([], {
    work: (app) => assert.rejects(app.applyDataset(other), conflict("the dataset 'given'", "'x_otherid'")),
  });
  const findings = await sequence.start([], {
    work: async (app) => (await app.call('/diagnostics')).value.diagnostics.filter(({ entity }) => entity === LINK),
  });
  assert.deepEqual(findings, [], 'the table is no longer a guess');
});

test('a dataset that states only the key leaves the guessed entity set, which the next one states', async (t) => {
  const data = { d: own({ idColumn: KEY }, [row(1)]), e: own({ entitySet: STATED.entitySet }, [row(2)]) };
  const sequence = await linkSequence(t, data);
  await writeTemplate(sequence, TEMPLATE);
  await sequence.start([D]);
  const { mapping } = sequence.kept.others[LINK];
  assert.equal(mapping.idColumn, KEY);
  assert.equal(isStated(mapping, 'entitySet'), false);
  await sequence.start([D, { id: 'e' }]);
  assert.equal(sequence.kept.others[LINK].mapping.entitySet, STATED.entitySet);
  assert.equal(sequence.kept.others[LINK].rows.length, 2);
  await sequence.assertAsNew([D, { id: 'e' }], 'two datasets');
});

test('a dataset that leaves the key open gets the guess, also when the table is named later', async (t) => {
  const sequence = await linkSequence(t, { d: own({ nameColumn: 'x_label' }, [row(1, GUESS)]) });
  await sequence.start([D]);
  await writeTemplate(sequence, TEMPLATE);
  await sequence.start([D]);
  assert.equal(sequence.kept.others[LINK].mapping.idColumn, GUESS);
  await sequence.assertAsNew([D], 'named later');
});

test('a refresh takes the new key, entity set and name column of its dataset, and the rows with them', async (t) => {
  const data = { d: own({ nameColumn: 'x_old' }, [row(1, GUESS), row(2, GUESS)]) };
  const sequence = await linkSequence(t, data);
  await writeTemplate(sequence, TEMPLATE);
  await sequence.start([D]);
  assert.equal(sequence.kept.others[LINK].rows.length, 2);
  data.d = own(STATED, [row(1), row(3)]);
  await sequence.start([D], { refresh: ['d'] });
  assert.deepEqual(sequence.kept.others[LINK].rows, [row(1), row(3)]);
  await sequence.assertAsNew([D], 'the key is stated');
  data.d = own({ ...STATED, entitySet: 'x_others', nameColumn: 'x_itemid' }, [row(1)]);
  await sequence.start([D], { refresh: ['d'] });
  await sequence.assertAsNew([D], 'the set and the name change');
  data.d = own({ ...STATED, idColumn: 'x_thirdid' }, [row(1, 'x_thirdid')]);
  await sequence.start([D], { refresh: ['d'] });
  assert.deepEqual(sequence.kept.others[LINK].rows, [row(1, 'x_thirdid')]);
  assert.equal(sequence.kept.others[LINK].mapping.idColumn, 'x_thirdid');
});

test('rows that were stored by the guessed key refuse a stated one that they lack', async (t) => {
  const data = { d: own(null, [row(1, GUESS)]), e: own(STATED, [row(2)]) };
  const sequence = await linkSequence(t, data);
  await writeTemplate(sequence, TEMPLATE);
  const both = [D, { id: 'e' }];
  const refused = conflict(LINK, `'${GUESS}'`, `'${KEY}'`, "the dataset 'e'", '1 row stored');
  await assert.rejects(sequence.fresh(both), refused);
  await sequence.start([D]);
  await assert.rejects(sequence.start(both), refused);
  // The state stays as it was.
  await sequence.start([D]);
  assert.deepEqual(sequence.kept.others[LINK].rows, [row(1, GUESS)]);
  // A row that has the same ID in both columns is no doubt.
  data.d = own(null, [{ ...row(1, GUESS), [KEY]: recordId(1) }]);
  await sequence.start([D], { refresh: ['d'] });
  await sequence.start(both);
  await sequence.assertAsNew(both, 'rows with both');
  assert.equal(sequence.kept.others[LINK].rows.length, 2);
});

test('two datasets that state different keys are refused, and the message names both', async (t) => {
  const data = { d: own(STATED, [row(1)]), e: own({ ...STATED, idColumn: 'x_otherid' }, [row(2, 'x_otherid')]) };
  const sequence = await linkSequence(t, data);
  const both = [D, { id: 'e' }];
  for (const template of [null, TEMPLATE]) {
    if (template) await writeTemplate(sequence, template);
    await assert.rejects(
      sequence.fresh(both),
      conflict("the dataset 'd' states 'x_itemgroupid'", "the dataset 'e' states 'x_otherid'"),
    );
  }
});

const T = { id: 't', temporary: true };
const OTHER = { entitySet: 'x_otherset', idColumn: 'x_otherid', nameColumn: 'x_other' };

for (const [name, template] of Object.entries({ 'a template names': TEMPLATE, 'nothing names': null }))
  test(`a temporary dataset takes the mapping of a table that ${name} along`, async (t) => {
    const data = {
      t: own({ ...STATED, fields: { x_label: { dataverseType: 'nvarchar' } } }, [row(1)]),
      d: own(OTHER, [row(2, 'x_otherid')]),
      e: own({ idColumn: KEY, nameColumn: 'x_itemid' }, [row(3)]),
    };
    for (const [label, steps] of Object.entries({
      'the other key after it': [[T], [D]],
      'nothing between': [[T], [], [D]],
      'nobody else': [[T], []],
      'another dataset states its key too': [[T, { id: 'e' }], [{ id: 'e' }]],
      'the other one came first': [[{ id: 'e' }], [{ id: 'e' }, T], [{ id: 'e' }]],
      'to and fro': [[T], [], [T]],
    })) {
      const sequence = await linkSequence(t, data);
      if (template) await writeTemplate(sequence, template);
      for (const profile of steps) await sequence.start(profile);
      await sequence.assertAsNew(steps.at(-1), label);
      await sequence.start(steps.at(-1));
      await sequence.assertAsNew(steps.at(-1), `${label}, restarted`);
      assert.equal(sequence.kept.others[LINK].rows.length > 0, steps.at(-1).length > 0, `${label}: rows`);
    }
  });

test('the key of a temporary dataset stays while rows are stored by it, and goes with them', async (t) => {
  const data = { t: own(STATED, [row(1)]), d: own(OTHER, [row(2, 'x_otherid')]) };
  const sequence = await linkSequence(t, data);
  await writeTemplate(sequence, TEMPLATE);
  const add = (app) => app.store.create(LINK, { [KEY]: recordId(7), x_label: 'Mine' }, { admin: true });
  await sequence.start([T], { work: add });
  const findings = await sequence.start([], {
    work: async (app) => (await app.call('/diagnostics')).value.diagnostics.filter(({ dataset }) => dataset === 't'),
  });
  const kept = findings.find(({ code }) => code === 'DATASET_KEY_KEPT');
  assert.deepEqual(kept?.keptKeys, [{ table: LINK, idColumn: KEY }]);
  assert.equal(sequence.kept.others[LINK].mapping.idColumn, KEY);
  await assert.rejects(sequence.start([D]), conflict(LINK, '1 row stored', `'${KEY}'`, "'x_otherid'"));
  await sequence.start([], { work: (app) => app.store.remove(LINK, recordId(7), { admin: true }) });
  await sequence.start([D]);
  await sequence.assertAsNew([D], 'the rows are gone');
});

test('a table that nobody else describes keeps its definition while it has rows', async (t) => {
  const sequence = await linkSequence(t, { t: own(STATED, [row(1)]), d: own(OTHER, [row(2, 'x_otherid')]) });
  const add = (app) => app.store.create(LINK, { [KEY]: recordId(7), x_label: 'Mine' }, { admin: true });
  await sequence.start([T], { work: add });
  for (const expected of [1, 0]) {
    const findings = await sequence.start([], {
      work: async (app) => (await app.call('/diagnostics')).value.diagnostics,
    });
    assert.equal(findings.filter(({ code }) => code === 'DATASET_KEY_KEPT').length, expected);
    const { mapping, rows } = sequence.kept.others[LINK];
    assert.deepEqual([mapping.entitySet, mapping.idColumn, rows.length], [STATED.entitySet, KEY, 1]);
  }
  await assert.rejects(sequence.start([D]), conflict('1 row stored'));
  await sequence.start([], { work: (app) => app.store.remove(LINK, recordId(7), { admin: true }) });
  await sequence.start([D]);
  await sequence.assertAsNew([D], 'the rows are gone');
});

// A row that the base preset has of a table that it does not describe, with its ID by the guess and by the stated key.
const OLDER = { ...row(9), [GUESS]: recordId(9) };
const olderSequence = (t, data) =>
  datasetSequence(t, data, {
    others: [LINK],
    presets: { base: { permissions: [], mappings: {}, tables: { [LINK]: [OLDER] } } },
  });
const ROWS_ONLY = own(null, [{ ...row(2), [GUESS]: recordId(2) }]);
const mine = (values) => (app) => app.store.create(LINK, { ...values, x_label: 'Mine' }, { admin: true });
const withoutMine = (app) => app.store.remove(LINK, recordId(7), { admin: true });

for (const [name, statement] of Object.entries({
  'another key': STATED,
  'the guessed key': { ...STATED, idColumn: GUESS },
})) {
  const ROW = { ...row(1), [GUESS]: recordId(1) };
  test(`a row older than the datasets has no mapping once nobody describes its table: ${name}`, async (t) => {
    const data = { t: own(statement, [ROW]), d: own(statement, [ROW]), e: ROWS_ONLY };
    for (const [label, steps] of Object.entries({
      'a temporary dataset stops': [[T], []],
      'one with only rows stays': [[{ id: 'e' }, T], [{ id: 'e' }]],
      'it comes and goes twice': [[T], [], [T], []],
      'one of two stops': [[D, T], [D]],
    })) {
      const sequence = await olderSequence(t, data);
      for (const profile of steps) await sequence.start(profile);
      await sequence.assertAsNew(steps.at(-1), label);
      await sequence.start(steps.at(-1));
      await sequence.assertAsNew(steps.at(-1), `${label}, restarted`);
    }
    const refreshed = await olderSequence(t, data);
    await refreshed.start([D]);
    data.d = {};
    await refreshed.start([D], { refresh: ['d'] });
    assert.equal(refreshed.kept.others[LINK].mapping, undefined);
    await refreshed.assertAsNew([D], 'a refresh drops the table');
  });

  test(`a row that a person added beside an older one keeps the mapping until it is gone: ${name}`, async (t) => {
    const sequence = await olderSequence(t, { t: own(statement, [ROW]) });
    await sequence.start([T], { work: mine({ [statement.idColumn]: recordId(7) }) });
    await sequence.start([]);
    const { mapping, rows } = sequence.kept.others[LINK];
    assert.deepEqual([mapping.entitySet, mapping.idColumn, rows.length], [STATED.entitySet, statement.idColumn, 2]);
    await sequence.start([T], { work: withoutMine });
    await sequence.start([]);
    await sequence.assertAsNew([], 'the row of the person is gone');
  });
}

test('a preset that replaces the data takes the mappings of the datasets along', async (t) => {
  const sequence = await linkSequence(t, { t: own(STATED, [row(1)]), d: own(OTHER, [row(2, 'x_otherid')]) });
  await writeTemplate(sequence, TEMPLATE);
  await sequence.start([{ id: 't' }]);
  await sequence.start([D], { presetMode: 'always' });
  await sequence.assertAsNew([D], 'the preset again');
  assert.equal(sequence.kept.others[LINK].mapping.idColumn, 'x_otherid');
});

const emptyState = (mappings = {}) => ({
  version: 1,
  mappings,
  tables: {},
  permissions: [],
  plugins: [],
  simulator: {},
});
const guessed = () => {
  const state = emptyState();
  addReferencedTables(state, [{ records: [], templates: { a: { source: TEMPLATE } }, forms: [], lists: [] }]);
  return state;
};
const fragment = (mapping = STATED, rows = [row(1)]) => ({ mappings: { [LINK]: mapping }, tables: { [LINK]: rows } });

test('mergeDataset() takes a stated key too, with and without a slice, and a guess of its own changes nothing', () => {
  for (const options of [undefined, { sliceId: 'd' }]) {
    const { state } = mergeDataset(guessed(), fragment(), options);
    assert.deepEqual(state.mappings[LINK], { ...STATED, relationships: {} });
    const guess = { ...guessed().mappings[LINK] };
    const again = mergeDataset(state, fragment(guess, [row(2)]), options && { sliceId: 'e' });
    assert.deepEqual(again.state.mappings[LINK], { ...STATED, relationships: {} });
    assert.equal(again.state.tables[LINK].length, 2);
    assert.throws(
      () => mergeDataset(state, fragment({ idColumn: 'x_otherid' }, [])),
      conflict("'x_itemgroupid'", "the supplied dataset states 'x_otherid'"),
    );
  }
});

test('an edited mapping stays, and a documented table keeps its key', () => {
  const edited = { entitySet: 'x_edited', idColumn: 'x_editedid', userConfigured: true };
  const { state } = mergeDataset(emptyState({ [LINK]: edited }), fragment(STATED, []));
  assert.deepEqual(state.mappings[LINK], edited);
  const reference = { idColumn: 'contactid', idColumnSource: 'dataverse-reference', inferred: true };
  assert.throws(
    () => mergeDataset(emptyState({ contact: reference }), { mappings: { contact: { idColumn: 'x_id' } } }),
    conflict('the Dataverse table reference', "'contactid'", "'x_id'"),
  );
});

// The mapping of a table whose Solution file leaves the key open (`sources`), or that only a relationship names (none).
const solution = (sources, more = {}) => ({
  entitySet: 'x_itemgroupses',
  entitySetSource: 'pluralized',
  idColumn: GUESS,
  idColumnSource: 'convention',
  relationships: { x_items: { entity: 'x_item' } },
  entitySetInferred: true,
  idColumnInferred: true,
  inferred: true,
  metadataSources: sources,
  ...more,
});
const KNOWN = {
  idColumn: 'x_solvedid',
  idColumnSource: 'solution',
  idColumnInferred: false,
};
const withSolution = (state, mapping) =>
  applySolutionData(state, {
    roots: [],
    mappings: mapping ? { [LINK]: mapping } : {},
    relationships: [],
    schema: { tables: {} },
    diagnostics: [],
  });

for (const [name, sources] of Object.entries({ 'defines without a key': ['Entity.xml'], 'only names': [] }))
  test(`a stated key replaces the guess for a table that a Solution ${name}, in either order`, () => {
    const merge = (state) => mergeDataset(state, fragment(), { sliceId: 'd' }).state;
    const second = merge(withSolution(emptyState(), solution(sources)));
    const restarted = withSolution(second, solution(sources));
    const first = withSolution(merge(emptyState()), solution(sources));
    for (const state of [second, restarted, first]) {
      assert.equal(state.mappings[LINK].idColumn, KEY);
      assert.equal(state.mappings[LINK].entitySet, STATED.entitySet);
      assert.deepEqual(state.mappings[LINK].relationships, { x_items: { entity: 'x_item' } });
    }
    assert.deepEqual(restarted.mappings[LINK], second.mappings[LINK]);
    // The statement of the dataset outlives the Solution.
    assert.equal(withSolution(restarted, null).mappings[LINK].idColumn, KEY);
    for (const state of [restarted, first])
      assert.throws(
        () => withSolution(state, solution(['Entity.xml'], KNOWN)),
        conflict("the dataset 'd' states 'x_itemgroupid'", "the Solution metadata states 'x_solvedid'"),
      );
    assert.throws(
      () => merge(withSolution(emptyState(), solution(['Entity.xml'], KNOWN))),
      conflict("the Solution metadata states 'x_solvedid'", "the dataset 'd' states 'x_itemgroupid'"),
    );
  });

test('a dataset that is taken back leaves the mapping of the Solution, of a preset and of a later merge', () => {
  const metadata = (mapping) => ({ mappings: { [LINK]: mapping } });
  const back = (state, more) => {
    takeBackMappings(state, ['t'], { ...more });
    return state.mappings[LINK];
  };
  const merge = (state, mapping, options) => mergeDataset(state, fragment(mapping, []), options).state;
  const t = { sliceId: 't' };
  for (const sources of [['Entity.xml'], []]) {
    const before = withSolution(emptyState(), solution(sources));
    const taken = back(merge(structuredClone(before), STATED, t), { metadata: metadata(solution(sources)) });
    assert.deepEqual(taken, before.mappings[LINK]);
  }
  const preset = { ...STATED, relationships: {} };
  const extra = { nameColumn: 'x_else', fields: { x_extra: { dataverseType: 'nvarchar' } } };
  assert.deepEqual(back(merge(emptyState({ [LINK]: preset }), extra, t)), preset);
  // Without an ID the merge is ordinary data, which stays.
  const both = merge(merge(emptyState({ [LINK]: preset }), extra, t), { labels: { 1033: 'Group' } });
  assert.deepEqual(back(both), { ...preset, labels: { 1033: 'Group' } });
  const edited = merge(emptyState(), STATED, t);
  edited.mappings[LINK].userConfigured = true;
  assert.equal(back(edited).idColumn, KEY, 'an edited mapping stays');
  const gone = merge(emptyState(), STATED, t);
  assert.equal(back(gone), undefined);
  assert.equal(Object.hasOwn(gone.tables, LINK), false);
});

test('a Solution states the key of a table that had a guess, unless stored rows lack it', () => {
  const known = solution(['Entity.xml'], KNOWN);
  const open = { [LINK]: { nameColumn: 'x_label' } };
  assert.equal(withSolution(emptyState(open), known).mappings[LINK].idColumn, 'x_solvedid');
  assert.throws(
    () => withSolution({ ...emptyState(open), tables: { [LINK]: [row(1, GUESS)] } }, known),
    conflict('the Solution metadata', `'${GUESS}'`, "'x_solvedid'"),
  );
});

test('a preset states the key of a table that a Solution leaves open, and is refused for another one', () => {
  const pack = { one: { name: 'One', mappings: { [LINK]: STATED }, tables: {} } };
  const resolved = (mapping) => {
    const state = withSolution(emptyState(), mapping);
    state.presets = { one: { name: 'One', builtin: true } };
    return resolvePreset(state, 'one', pack).mappings[LINK];
  };
  assert.equal(resolved(solution(['Entity.xml'])).idColumn, KEY);
  assert.throws(
    () => resolved(solution(['Entity.xml'], KNOWN)),
    conflict("the Solution metadata states 'x_solvedid'", "the preset 'one' states 'x_itemgroupid'"),
  );
  const saved = withSolution({ ...emptyState(), presets: structuredClone(pack) }, solution(['Entity.xml']));
  assert.equal(saved.presets.one.mappings[LINK].idColumn, KEY);
});

test('a description of a start takes the stated key as the start does', () => {
  const state = withSolution(emptyState(), solution([]));
  addStartTables(state, { tables: {}, mappings: { [LINK]: STATED }, names: [] });
  assert.equal(state.mappings[LINK].idColumn, KEY);
});

test('the marks of a guess do not pass to a statement', () => {
  const [guess] = Object.values(guessed().mappings).filter((mapping) => mapping.idColumn === GUESS);
  for (const mapping of [mergedMapping(STATED, guess), mergedMapping(guess, STATED)])
    for (const property of ['entitySet', 'idColumn']) assert.ok(isStated(mapping, property), property);
});

const setConflict =
  (...texts) =>
  (error) => {
    assert.equal(error.code, 'DATASET_ENTITY_SET_CONFLICT', error.message);
    for (const text of texts) assert.ok(error.message.includes(text), `${text} in: ${error.message}`);
    return true;
  };
const SOLVED = { ...KNOWN, entitySet: 'x_solvedset', entitySetSource: 'solution', entitySetInferred: false };
const solved = (more) => solution(['Entity.xml'], { ...SOLVED, inferred: false, ...more });

test('two sources that state different entity sets are refused in either order, and the message names both', async (t) => {
  const other = { entitySet: 'x_otherset' };
  const sequence = await linkSequence(t, { d: own(STATED, [row(1)]), e: own(other, []) });
  await assert.rejects(
    sequence.fresh([D, { id: 'e' }]),
    setConflict("the dataset 'd' states 'x_itemgroupset'", "the dataset 'e' states 'x_otherset'"),
  );
  // A dataset that states the entity set alone is named too.
  await assert.rejects(
    sequence.fresh([{ id: 'e' }, D]),
    setConflict("the dataset 'e' states 'x_otherset'", "the dataset 'd' states 'x_itemgroupset'"),
  );
  const merge = (state) => mergeDataset(state, fragment(other, []), { sliceId: 'e' }).state;
  const names = ["the Solution metadata states 'x_solvedset'", "the dataset 'e' states 'x_otherset'"];
  assert.throws(() => merge(withSolution(emptyState(), solved())), setConflict(...names));
  assert.throws(() => withSolution(merge(emptyState()), solved()), setConflict(...names));
  const open = withSolution(emptyState(), solution(['Entity.xml']));
  assert.throws(() => withSolution(merge(open), solved()), setConflict(...names), 'the Solution left it open before');
  const edited = { ...STATED, entitySet: 'x_edited', userConfigured: true };
  assert.deepEqual(merge(emptyState({ [LINK]: edited })).mappings[LINK], edited);
});

test('the collection name of a Solution table gives way to a stated entity set', () => {
  const collection = solved({ entitySet: 'x_collection', entitySetSource: 'solution-collection-name' });
  const merge = (state) =>
    mergeDataset(state, fragment({ entitySet: STATED.entitySet }, []), { sliceId: 'd' }).state.mappings[LINK];
  assert.equal(withSolution(emptyState(), collection).mappings[LINK].entitySet, 'x_collection');
  assert.equal(merge(withSolution(emptyState(), collection)).entitySet, STATED.entitySet);
});

test('a saved preset that states another key or entity set than a Solution is refused when it is applied', () => {
  const resolved = (mapping, { userConfigured, edited, metadata = solved() } = {}) => {
    const presets = { saved: { name: 'Saved', userConfigured, mappings: { [LINK]: mapping }, tables: {} } };
    const started = withSolution({ ...emptyState(edited && { [LINK]: edited }), presets }, metadata);
    // The next start compares the copy again.
    return resolvePreset(withSolution(started, metadata), 'saved').mappings[LINK];
  };
  for (const userConfigured of [undefined, true]) {
    assert.throws(
      () => resolved({ idColumn: KEY }, { userConfigured }),
      conflict("the Solution metadata states 'x_solvedid'", "the preset 'saved' states 'x_itemgroupid'"),
    );
    assert.throws(
      () => resolved({ entitySet: STATED.entitySet }, { userConfigured }),
      setConflict("the Solution metadata states 'x_solvedset'", "the preset 'saved' states 'x_itemgroupset'"),
    );
  }
  const same = resolved({ idColumn: 'x_solvedid', nameColumn: 'x_label' });
  assert.deepEqual([same.idColumn, same.entitySet, same.nameColumn], ['x_solvedid', 'x_solvedset', 'x_label']);
  // A copy of what an earlier Solution said, and a guess, are no statements of the preset.
  for (const copy of [solved({ idColumn: 'x_formerid', entitySet: 'x_formerset' }), solution([])])
    assert.equal(resolved(copy).idColumn, 'x_solvedid');
  const edited = { ...STATED, userConfigured: true };
  assert.equal(resolved(edited).idColumn, KEY, 'the mapping in the preset was edited');
  assert.equal(
    resolved({ idColumn: 'x_otherid' }, { edited }).idColumn,
    'x_otherid',
    'the one in the state was edited',
  );
});

test('a Solution is refused for another key or entity set than a preset or the project stated in the state', () => {
  const source = 'the data that the state already has';
  const plain = (mapping) => emptyState({ [LINK]: mapping });
  const named = (mapping) => withSolution(plain({ ...mapping, solutionRelationships: [] }), solution([]));
  for (const before of [plain, named]) {
    assert.throws(
      () => withSolution(before({ idColumn: KEY }), solved()),
      conflict(`${source} states '${KEY}'`, "the Solution metadata states 'x_solvedid'"),
    );
    assert.throws(
      () => withSolution(before({ entitySet: STATED.entitySet }), solved()),
      setConflict(`${source} states '${STATED.entitySet}'`, "the Solution metadata states 'x_solvedset'"),
    );
    const open = withSolution(before(STATED), solution(['Entity.xml'])).mappings[LINK];
    assert.deepEqual([open.idColumn, open.entitySet], [KEY, STATED.entitySet], 'a guess of the Solution gives way');
  }
  // None of these is a statement of a preset or the project.
  const edited = { ...STATED, userConfigured: true };
  assert.equal(withSolution(plain(edited), solved()).mappings[LINK].idColumn, KEY);
  const others = { 'a stand-in': { dataverseOnly: true }, 'an inferred one': { inferred: true } };
  for (const [name, marks] of Object.entries(others))
    assert.equal(withSolution(plain({ ...STATED, ...marks }), solved()).mappings[LINK].idColumn, 'x_solvedid', name);
  const renamed = solved({ idColumn: 'x_renamedid', entitySet: 'x_renamedset' });
  assert.equal(withSolution(withSolution(emptyState(), solved()), renamed).mappings[LINK].idColumn, 'x_renamedid');
  // What the Solution filled in beside the key of the project is no statement of the project.
  const filled = withSolution(plain({ idColumn: 'x_solvedid' }), solved());
  assert.doesNotThrow(() => withSolution(filled, solved({ entitySet: 'x_renamedset' })));
});
