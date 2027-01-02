// @test-kind contract: after any sequence of profile changes, refreshes and take-backs the kept state has the rows, and its records the claims, of a new state of the same profile (mirage/docs/data-packs.md, "Changed packs and kept state")
import test from 'node:test';
import assert from 'node:assert/strict';
import { datasetSequence, region, sequenceMappings } from './support/dataset-sequence.mjs';
import { recordId } from './support/hosted-site.mjs';
import {
  applyStartupDatasets,
  mergeDataset,
  refreshDataset,
  refreshDatasets,
  takeBackDatasets,
} from '../lib/data-generation.mjs';
import { startRows } from '../lib/start-rows.mjs';

const F = { id: 'f', file: true };
const P = { id: 'p' };
const Q = { id: 'q' };
const QQ = { id: 'q', patchRows: true };
const PP = { id: 'p', patchRows: true };
const T = { id: 't', temporary: true };
const remove = (app) => app.store.remove('x_place', recordId(1), { admin: true });

/** Each: the content, the steps of the kept state as `[profile, options, change of the content before it]`. */
const CASES = {
  '1 a refresh of a dataset whose base preset has rows': {
    data: { p: { base: 'wide', places: { 1: { x_name: 'One', x_region: region(1) } } } },
    options: { presets: { wide: { places: {}, regions: { 1: { x_name: 'North' } } } } },
    steps: [[[P]], [[P], { refresh: ['p'] }]],
  },
  '2 a file loses patchRows: false and a column': {
    data: { f: { places: { 1: { x_name: 'A', x_code: '1' } } } },
    steps: [
      [[{ ...F, patchRows: false }]],
      [[F], { refresh: ['f'] }, (data) => (data.f.places = { 1: { x_name: 'B' } })],
      [[F], { refresh: ['f'] }, (data) => (data.f.places = { 1: { x_kind: 'C' } })],
    ],
  },
  '2 a file loses temporary and a column': {
    data: { f: { places: { 1: { x_name: 'A', x_code: '1' } } } },
    steps: [
      [[{ ...F, temporary: true }]],
      [[F], { refresh: ['f'] }, (data) => (data.f.places = { 1: { x_name: 'B' } })],
    ],
  },
  '3 a file is added before a patching dataset': {
    data: { f: { places: { 1: { x_name: 'Hosted' } } }, p: { places: { 1: { x_name: 'Pack' } } } },
    steps: [[[PP]], [[F, PP]], [[F, PP], { refresh: ['f', 'p'] }]],
  },
  '3 a file is added before another file': {
    data: { f: { places: { 1: { x_name: 'F', x_code: 'F' } } }, q: { places: { 1: { x_name: 'Q' } } } },
    steps: [[[{ ...Q, file: true }]], [[F, { ...Q, file: true }]]],
  },
  '3 two datasets change their places': {
    data: { f: { places: { 1: { x_name: 'F' } } }, p: { places: { 1: { x_name: 'P' } } } },
    steps: [[[F, PP]], [[PP, F]], [[F, PP]]],
  },
  '3 a temporary dataset is taken back and named again before another one': {
    data: { t: { places: { 1: { x_name: 'T' } } }, p: { places: { 1: { x_name: 'P', x_code: 'P' } } } },
    steps: [[[T, P]], [[P]], [[T, P]]],
  },
  '4a an earlier dataset gains the row of a file that a later one filled': {
    data: { f: { places: { 1: { x_name: 'F' } } }, p: {}, q: { places: { 1: { x_code: '2' } } } },
    steps: [[[F, P, Q]], [[F, P, Q], { refresh: ['p'] }, (data) => (data.p.places = { 1: { x_code: '1' } })]],
  },
  '4b an earlier dataset gains the row of a later one, and loses it again': {
    data: { p: {}, q: { places: { 1: { x_name: 'Two', x_code: '2' } } } },
    steps: [
      [[P, Q]],
      [[P, Q], { refresh: ['p'] }, (data) => (data.p.places = { 1: { x_name: 'One' } })],
      [[P, Q], { refresh: ['p', 'q'] }],
      [[P, Q], { refresh: ['p'] }, (data) => (data.p.places = {})],
    ],
  },
  '4c a file gets patchRows: false after another dataset filled its row': {
    data: { f: { places: { 1: { x_name: 'F' } } }, p: { places: { 1: { x_name: 'P', x_code: 'P' } } } },
    steps: [[[F, P]], [[{ ...F, patchRows: false }, P], { refresh: ['f'] }], [[F, P], { refresh: ['f'] }]],
  },
  '5 dates that a dataset fills into the row of a file move with asOf': {
    data: { f: { places: { 1: { x_name: 'F' } } }, p: { places: { 1: { x_duedate: '2026-12-02' } } } },
    options: { time: { asOf: '2026-11-30' } },
    steps: [[[F, P]], [[F, P], { days: 10 }], [[F, P], { days: 20, refresh: ['f'] }], [[F, P], { days: 30 }]],
  },
  '5 the dates of a file stay known when the dataset before it is refreshed': {
    data: {
      p: { places: { 1: { x_duedate: '2026-12-02' } } },
      f: { places: { 1: { x_opened: '2026-12-05' } } },
    },
    options: { time: { asOf: '2026-11-30' } },
    steps: [[[P, F]], [[P, F], { days: 10, refresh: ['p'] }], [[P, F], { days: 20 }]],
  },
  '6 a temporary dataset goes, and a file has the same row': {
    data: { t: { places: { 1: { x_name: 'A', x_code: '1' } } }, f: { places: { 1: { x_name: 'A' } } } },
    steps: [[[T, F]], [[F]]],
  },
  '6 a temporary dataset goes, and a patching dataset has the same row': {
    data: { t: { places: { 1: { x_name: 'A', x_code: '1' } } }, p: { places: { 1: { x_name: 'A' } } } },
    steps: [[[T, PP]], [[PP]]],
  },
  '7a a deleted row comes back with the columns of the other dataset': {
    data: {
      f: { places: { 1: { x_name: 'Hosted' } } },
      p: { places: { 1: { x_name: 'Sample', x_code: '1' } } },
    },
    steps: [
      [[F, P], { work: remove }],
      [[F, P], { refresh: ['f'] }],
    ],
  },
  '7b the same by a refresh of the later dataset, which changes then': {
    data: { f: { places: { 1: { x_name: 'Hosted' } } }, p: { places: { 1: { x_name: 'Sample', x_code: '1' } } } },
    steps: [
      [[F, P], { work: remove }],
      [[F, P], { refresh: ['p'] }],
      [[F, P], { refresh: ['p'] }, (data) => (data.p.places = { 1: { x_name: 'Sample2', x_code: '2' } })],
    ],
  },
  '7c refreshing a hidden additive row restores the earlier row and a later patch': {
    data: {
      p: { places: { 1: { x_name: 'First' }, 2: { x_name: 'Unchanged' } } },
      q: { places: { 1: { x_name: 'Hidden' } } },
      f: { places: { 1: { x_code: 'File' } } },
    },
    steps: [
      [[P, Q, F], { work: remove }],
      [[P, Q, F], { refresh: ['q'] }],
      [[P, Q, F], { refresh: ['q'] }],
    ],
  },
  '7d refreshing a temporary dataset restores a shared target before checking its lookup': {
    data: {
      p: { places: { 1: { x_name: 'First' } } },
      t: { places: { 1: { x_name: 'Hidden' } } },
    },
    steps: [
      [[P, T], { work: remove }],
      [
        [P, T],
        { refresh: ['t'] },
        (data) => (data.t.places[2] = { x_parent: { id: recordId(1), logical_name: 'x_place' } }),
      ],
      [[P]],
    ],
  },
  '8 the base preset of a patching dataset changes, and then goes': {
    data: {
      p: { base: 'wide', places: { 1: { x_kind: 'P' } } },
      f: { places: { 1: { x_name: 'F' } } },
    },
    options: { presets: { wide: { places: { 1: { x_code: 'A' } } } } },
    steps: [
      [[PP, F]],
      [[PP, F], { refresh: ['p'] }, (_data, { presets }) => (presets.wide.places = { 1: { x_code: 'B' } })],
      [[PP, F], { refresh: ['p'] }, (data) => (data.p = {})],
    ],
  },
  'two datasets write the same column, which each of them loses and gets back': {
    data: {
      f: { places: { 1: { x_name: 'F' } } },
      p: { places: { 1: { x_name: 'P', x_code: 'P' } } },
      q: { places: { 1: { x_name: 'Q', x_code: 'Q' } } },
    },
    steps: [
      [[F, PP, QQ]],
      [[F, PP, QQ], { refresh: ['p'] }, (data) => (data.p.places = { 1: { x_name: 'P2', x_code: 'P2' } })],
      [[F, PP, QQ], { refresh: ['q'] }, (data) => (data.q.places = { 1: { x_name: 'Q2' } })],
      [[F, PP, QQ], { refresh: ['q'] }, (data) => (data.q.places = {})],
      [[F, PP, QQ], { refresh: ['p'] }, (data) => (data.p.places = { 1: { x_code: 'P3' } })],
      [
        [F, PP, QQ],
        { refresh: ['p', 'q'] },
        (data) => {
          data.p.places = { 1: { x_name: 'P4', x_code: 'P4' } };
          data.q.places = { 1: { x_name: 'Q4', x_code: 'Q4' } };
        },
      ],
    ],
  },
  'a column goes from the table and from the datasets': {
    data: {
      f: { places: { 1: { x_opened: '2026-12-05' } } },
      p: { places: { 1: { x_name: 'P', x_duedate: '2026-12-02' } } },
    },
    options: { mappings: sequenceMappings() },
    steps: [
      [[F, P]],
      [
        [F, P],
        { refresh: ['p'] },
        (data, { mappings }) => {
          delete mappings.x_place.fields.x_duedate;
          data.p.places = { 1: { x_name: 'P' } };
        },
      ],
      [
        [F, P],
        { refresh: ['f'] },
        (data, { mappings }) => {
          delete mappings.x_place.fields.x_opened;
          data.f.places = { 1: {} };
        },
      ],
    ],
  },
};

const rule = (id, value) => ({ id, entity: 'x_place', operations: ['update'], set: { x_kind: value } });
const grant = (id, scope = 'global') => ({ id, entity: 'x_place', scope, read: true, roles: ['Members'] });
/** What the dataset `name` supplies: some entries of its own, and some with the IDs of every other dataset. */
const accessFor = (name, { only = false } = {}) => ({
  plugins: [rule(`${name}-rule`, name), ...(only ? [] : [rule('shared-rule', name)])],
  permissions: [grant(`${name}-read`), ...(only ? [] : [grant('shared-read', name === 'p' ? 'global' : 'self')])],
  personaCatalog: {
    version: 1,
    groups: [
      {
        id: 'team',
        label: `Team ${name}`,
        subgroups: [
          { id: 'all', label: `All ${name}` },
          { id: name, label: name },
        ],
      },
      { id: name, label: name },
    ],
    personas: [
      { key: `${name}-own`, contactId: recordId(1), label: name, group: name },
      ...(only
        ? []
        : [{ key: 'shared', contactId: recordId(2), label: name, group: 'team', subgroup: name, context: 'x' }]),
    ],
    contexts: only ? [] : [{ id: 'x', label: name }],
    scenarios: only ? [] : [{ id: 'visit', label: name, group: 'team', persona: 'shared', startPath: '/' }],
  },
});
const accessData = () => ({ p: accessFor('p'), q: accessFor('q'), t: accessFor('t') });
const SLICE = { groupMetadata: 'slice' };
Object.assign(CASES, {
  'the same rule, permission and persona in datasets that change their order': {
    data: accessData(),
    steps: [[[P, Q]], [[Q, P]], [[P, Q]], [[T, Q, P]], [[Q, P]], [[T, P, Q]]],
  },
  'the same of them goes from one dataset and comes back': {
    data: accessData(),
    steps: [
      [[P, Q]],
      [[P, Q], { refresh: ['p'] }],
      [[P, Q], { refresh: ['p'] }, (data) => (data.p = accessFor('p', { only: true }))],
      [[P, Q], { refresh: ['p'] }, (data) => (data.p = {})],
      [[P, Q], { refresh: ['p'] }, (data) => (data.p = accessFor('p'))],
      [[P, Q], { refresh: ['q'] }, (data) => (data.q = {})],
    ],
  },
  'a dataset that refines the texts of persona groups changes its place and its texts': {
    data: accessData(),
    options: { presets: { base: { personaCatalog: accessFor('base', { only: true }).personaCatalog } } },
    steps: [
      [[P, { ...Q, ...SLICE }]],
      [[{ ...Q, ...SLICE }, P]],
      [[{ ...Q, ...SLICE }, P], { refresh: ['q'] }, (data) => (data.q.personaCatalog.groups[0].label = 'Renamed')],
      [[{ ...Q, ...SLICE }, P], { refresh: ['q'] }, (data) => (data.q = {})],
    ],
  },
  'the base preset of a dataset has the permission and persona of another one': {
    data: { p: accessFor('p'), q: { ...accessFor('q', { only: true }), base: 'wide' } },
    options: { presets: { wide: { places: {}, permissions: [grant('shared-read', 'self')] } } },
    steps: [[[P, Q]], [[Q, P]], [[Q, P], { refresh: ['q'] }, (data) => (data.q = {})]],
  },
});

const DAY = 86_400_000;
for (const [name, { data, options = {}, steps }] of Object.entries(CASES))
  test(name, async (t) => {
    const sequence = await datasetSequence(t, data, options);
    let compared = 0;
    for (const [index, [profile, { days = 0, ...step } = {}, change]] of steps.entries()) {
      change?.(data, options);
      const clock = options.time ? { clock: { now: () => Date.parse('2026-12-10T12:00:00Z') + days * DAY } } : {};
      await sequence.start(profile, { ...step, ...clock });
      if (step.work) continue;
      await sequence.assertAsNew(profile, `step ${index + 1}`, clock);
      compared++;
    }
    assert.ok(compared);
  });

test('9 a dropped row that other data needs stays, and the refresh names it', async (t) => {
  const data = { p: { places: { 1: { x_region: region(1) } }, regions: { 1: { x_name: 'N' }, 2: { x_name: 'S' } } } };
  const sequence = await datasetSequence(t, data);
  await sequence.start([P], {
    work: (app) => app.store.create('x_place', { x_placeid: recordId(9), x_region: region(2) }, { admin: true }),
  });
  data.p.regions = { 1: { x_name: 'N' } };
  const answer = await sequence.start([P], { work: (app) => app.call('/datasets/p/refresh', 'POST', {}) });
  assert.equal(answer.status, 200, JSON.stringify(answer.value));
  assert.deepEqual(answer.value.refreshed.keptRows, [{ table: 'x_region', id: recordId(2) }]);
  assert.deepEqual(Object.keys(sequence.kept.rows), ['x_place 1', 'x_place 9', 'x_region 1', 'x_region 2']);
});

test('11 a row that loses a column with a temporary dataset gets a new version', async (t) => {
  const data = { t: { places: { 1: { x_name: 'T', x_code: 'T' } } }, f: { places: { 1: { x_name: 'F' } } } };
  const sequence = await datasetSequence(t, data);
  await sequence.start([T, F]);
  await sequence.start([T, F], { refresh: ['t'] });
  const before = sequence.kept.versions['x_place 1'];
  await sequence.start([F]);
  assert.deepEqual(sequence.kept.rows, { 'x_place 1': [{ x_name: 'F' }] });
  assert.ok(sequence.kept.versions['x_place 1'] > before);
});

test('a changed row of a temporary dataset stays, under the columns of the datasets that write into it', async (t) => {
  const data = {
    t: { places: { 1: { x_name: 'T', x_code: 'T' }, 2: { x_name: 'T' } } },
    f: { places: { 1: { x_name: 'F' } } },
  };
  const sequence = await datasetSequence(t, data);
  await sequence.start([T, F], {
    work: (app) => app.store.update('x_place', recordId(1), { x_code: 'Mine' }, { admin: true }),
  });
  await sequence.start([F]);
  const names = () => sequence.kept.rows['x_place 1'].map(({ x_name: name, x_code: code }) => [name, code]);
  assert.deepEqual(names(), [['F', 'Mine']]);
  data.f.places = {};
  await sequence.start([F], { refresh: ['f'] });
  assert.deepEqual(names(), [['T', 'Mine']]);
  assert.deepEqual(Object.keys(sequence.kept.rows), ['x_place 1']);
});

test('a refresh of another dataset is no change of a temporary row', async (t) => {
  const data = { t: { places: { 1: { x_code: 'T' } } }, f: { places: { 1: { x_name: 'F' } } } };
  const sequence = await datasetSequence(t, data);
  await sequence.start([T, F]);
  data.f.places = { 1: { x_name: 'F2' } };
  await sequence.start([T, F], { refresh: ['f'] });
  await sequence.start([F]);
  assert.deepEqual(sequence.kept.rows, { 'x_place 1': [{ x_name: 'F2' }] });
});

test('10 a preset without rows leaves the datasets, their rows and their additive permissions', async (t) => {
  const data = { p: { places: { 1: { x_name: 'P' } }, permissions: [grant('dataset-read')] } };
  const presets = { grants: { permissions: [grant('preset-read')] } };
  const sequence = await datasetSequence(t, data, { presets });
  const profile = [{ ...P, additivePermissions: true }];
  await sequence.start(profile);
  const { versions, claims } = sequence.kept;
  await sequence.start(profile, {
    async work(app) {
      assert.equal((await app.call('/presets/grants/apply', 'POST', {})).status, 200);
      assert.deepEqual(
        app.store.state.permissions.map(({ id }) => id),
        ['preset-read', 'dataset-read'],
      );
    },
  });
  assert.deepEqual(sequence.kept.versions, versions);
  assert.deepEqual(sequence.kept.claims, claims);
  data.p.places = { 2: { x_name: 'Other' } };
  await sequence.start(profile, { refresh: ['p'] });
  assert.deepEqual(sequence.kept.rows, { 'x_place 2': [{ x_name: 'Other' }] });
});

const UNCHANGED = {
  'a pack dataset': [P],
  'a file and a dataset that fills it': [F, P],
  'a patching dataset over a file': [F, PP],
  'a file over a dataset': [P, F],
};
for (const [name, profile] of Object.entries(UNCHANGED))
  test(`12 an unchanged refresh keeps the versions: ${name}`, async (t) => {
    const row = { 1: { x_name: 'F' }, 2: { x_name: 'Only F' } };
    const data = { f: { places: row }, p: { base: 'wide', places: { 3: { x_name: 'Only P' } } } };
    const presets = { wide: { places: { 1: { x_name: 'P', x_code: 'P' } } } };
    const sequence = await datasetSequence(t, data, { presets });
    await sequence.start(profile);
    const { versions } = sequence.kept;
    for (const { id } of profile) {
      await sequence.start(profile, { refresh: [id] });
      assert.deepEqual(sequence.kept.versions, versions, id);
    }
  });

const plainState = (tables) => ({ mappings: {}, tables, permissions: [], plugins: [] });
const itemOf = (id, options) => ({ id, profile: id, pack: 'contoso', counts: {}, ...options });

test('a joint refresh keeps only the dropped rows that the final data still needs', async () => {
  const regions = [1, 2, 3].map((n) => ({ x_regionid: recordId(n) }));
  const places = [1, 2, 3].map((n) => ({ x_placeid: recordId(n + 10), x_region: region(n) }));
  const datasets = { p: { tables: { x_region: regions } }, q: { tables: { x_place: places } } };
  const sources = { packs: [{ id: 'contoso', datasets }] };
  const items = [itemOf('p'), itemOf('q')];
  const state = plainState({});
  await applyStartupDatasets(state, items, sources);
  state.tables.x_own = [{ x_ownid: recordId(99), x_place: { id: recordId(13), logical_name: 'x_place' } }];
  datasets.p = { tables: {} };
  datasets.q = { tables: { x_place: [places[1]] } };
  const [q, p] = await refreshDatasets(state, items.toReversed(), sources);
  assert.deepEqual(state.tables.x_region, regions.slice(1));
  assert.deepEqual(state.tables.x_place, places.slice(1));
  assert.deepEqual(p.removed, { x_region: 1 });
  assert.deepEqual(
    p.keptRows,
    regions.slice(1).map(({ x_regionid }) => ({ table: 'x_region', id: x_regionid })),
  );
  assert.deepEqual(q.keptRows, [{ table: 'x_place', id: recordId(13) }]);
  state.tables.x_own = [];
  datasets.q = { tables: {} };
  await refreshDatasets(state, items, sources);
  assert.deepEqual(state.tables.x_region, []);
  assert.deepEqual(state.tables.x_place, []);
});

test('a contact dropped together with its own web role assignment has no reference to keep it', async () => {
  const portal = { records: [{ kind: 'webrole', id: recordId(50), name: 'Reviewer' }] };
  const datasets = {
    p: {
      tables: { contact: [{ contactid: recordId(1), statecode: 0 }] },
      personaRoles: [{ contactId: recordId(1), roles: ['Reviewer'] }],
    },
  };
  const sources = { packs: [{ id: 'contoso', datasets }], portal };
  const state = plainState({});
  await applyStartupDatasets(state, [itemOf('p')], sources);
  assert.equal(state.simulator.contactRoles.length, 1);
  datasets.p = { tables: {} };
  const report = await refreshDataset(state, itemOf('p'), sources);
  assert.deepEqual(state.simulator.contactRoles, []);
  assert.deepEqual(state.tables.contact, []);
  assert.deepEqual(report.removed, { contact: 1 });
  assert.equal(report.keptRows, undefined);
});

test('a refresh cannot move a shared target behind an unchanged lookup', async () => {
  const target = { tables: { x_region: [{ x_regionid: recordId(1) }] } };
  const lookup = { tables: { x_place: [{ x_placeid: recordId(2), x_region: region(1) }] } };
  const datasets = { p: target, q: lookup, r: target };
  const sources = { packs: [{ id: 'contoso', datasets }] };
  const items = [itemOf('p'), itemOf('q'), itemOf('r')];
  const kept = plainState({});
  await applyStartupDatasets(kept, items, sources);
  datasets.p = { tables: {} };
  const error = { code: 'DATASET_LOOKUP_UNRESOLVED' };
  await assert.rejects(applyStartupDatasets(plainState({}), items, sources), error);
  await assert.rejects(refreshDataset(kept, items[0], sources), error);
});

test('a later patch does not supply the target of an earlier patch during a refresh', async () => {
  const target = { x_regionid: recordId(1) };
  const place = { x_placeid: recordId(2) };
  const patch = { ...place, x_region: region(1) };
  const datasets = {
    p: { tables: { x_region: [target], x_place: [place] } },
    q: { tables: { x_place: [patch] } },
    r: { tables: { x_region: [target], x_place: [patch] } },
  };
  const items = [itemOf('p'), itemOf('q', { patchRows: true }), itemOf('r', { patchRows: true })];
  const sources = { packs: [{ id: 'contoso', datasets }] };
  const kept = plainState({});
  await applyStartupDatasets(kept, items, sources);
  datasets.p = { tables: { x_place: [place] } };
  const error = { code: 'DATASET_LOOKUP_UNRESOLVED' };
  await assert.rejects(applyStartupDatasets(plainState({}), items, sources), error);
  await assert.rejects(refreshDataset(kept, items[0], sources), error);
});

test('a newly inserted dataset cannot use a target only a later dataset supplies', async () => {
  const datasets = {
    p: { tables: { x_place: [{ x_placeid: recordId(2), x_region: region(1) }] } },
    q: { tables: { x_region: [{ x_regionid: recordId(1) }] } },
  };
  const sources = { packs: [{ id: 'contoso', datasets }] };
  const items = [itemOf('p'), itemOf('q')];
  const kept = plainState({});
  await applyStartupDatasets(kept, [items[1]], sources);
  for (const state of [plainState({}), kept])
    await assert.rejects(applyStartupDatasets(state, items, sources), { code: 'DATASET_LOOKUP_UNRESOLVED' });
});

/** How many entries of lists `run` reads one after the other, by a loop or by a copy of the list. */
async function entriesRead(run) {
  let count = 0;
  const original = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);
  function* counted() {
    for (let index = 0; index < this.length; index++) {
      count++;
      yield this[index];
    }
  }
  Object.defineProperty(Array.prototype, Symbol.iterator, { ...original, value: counted });
  try {
    await run();
  } finally {
    Object.defineProperty(Array.prototype, Symbol.iterator, original);
  }
  return count;
}

test('13 the work of a refresh grows with the rows, not with their square', async () => {
  const counts = [];
  for (const size of [200, 400]) {
    const rows = (columns) => Array.from({ length: size }, (_, n) => ({ x_placeid: recordId(n + 1), ...columns }));
    const datasets = {
      p: { tables: { x_place: rows({ x_name: 'P' }) } },
      q: { tables: { x_place: rows({ x_code: 'Q' }) } },
    };
    const sources = { packs: [{ id: 'contoso', datasets }], library: {} };
    const items = [itemOf('p'), itemOf('q', { patchRows: true })];
    const state = plainState({});
    await applyStartupDatasets(state, items, sources);
    // The rows are those of the other dataset from now on.
    datasets.p = { tables: { x_place: [] } };
    counts.push(await entriesRead(() => refreshDataset(state, items[0], sources)));
    assert.equal(state.tables.x_place.length, size);
    assert.deepEqual(state.tables.x_place[0], { x_placeid: recordId(1), x_code: 'Q' });
  }
  const [small, large] = counts;
  assert.ok(small > 200, `the count sees the rows: ${small}`);
  assert.ok(large < small * 2.2, `${small} entries for 200 rows, ${large} for 400`);
});

test('14 the rows of a start that applies a preset with data again have those of the datasets', async () => {
  const team = { teamid: recordId(1), name: 'Dataset' };
  const pack = { id: 'contoso', datasets: { p: { tables: { team: [team] } } } };
  const saved = plainState({ team: [] });
  await applyStartupDatasets(saved, [itemOf('p')], { packs: [pack], library: {} });
  const read = (preset) =>
    startRows(
      {},
      {
        saved,
        preset: 'base',
        presetMode: 'always',
        presets: () => ({ base: { name: 'Base', ...preset } }),
        datasets: [itemOf('p')],
        packs: [pack],
      },
    );
  for (const preset of [{ tables: { team: [] } }, { plugins: [] }]) {
    const { tables, names, unread } = read(preset);
    assert.deepEqual({ tables, names, unread }, { tables: { team: [team] }, names: ['team'], unread: [] });
  }
});

test('a dataset that the project no longer names keeps its rows, also through a refresh, and has its place when it is named again', async (t) => {
  const data = {
    f: { places: { 1: { x_name: 'F' } } },
    p: { places: { 1: { x_name: 'P', x_code: 'P' }, 2: { x_name: 'P' } } },
  };
  const sequence = await datasetSequence(t, data);
  await sequence.start([F, P]);
  const { rows } = sequence.kept;
  await sequence.start([F]);
  assert.deepEqual(sequence.kept.rows, rows);
  data.f.places = { 1: { x_kind: 'F' } };
  await sequence.start([F], { refresh: ['f'] });
  assert.deepEqual(sequence.kept.rows, {
    'x_place 1': [{ x_kind: 'F', x_name: 'P', x_code: 'P' }],
    'x_place 2': [{ x_name: 'P' }],
  });
  await sequence.start([P, F]);
  await sequence.assertAsNew([P, F], 'named again');
});

test('a temporary dataset goes from under a slice of mergeDataset(), which keeps its whole row', async () => {
  const row = (columns) => ({ tables: { x_place: [{ x_placeid: recordId(1), ...columns }] } });
  const slice = row({ x_name: 'Merged', x_kind: 'Merged' });
  for (const options of [{}, { patchRows: true }]) {
    const merge = (state) => mergeDataset(state, slice, { packId: 'contoso', sliceId: 'mine', ...options }).state;
    const started = plainState({});
    const t = itemOf('t', { temporary: true });
    const datasets = { t: row({ x_name: 'T', x_code: 'T' }) };
    await applyStartupDatasets(started, [t], { packs: [{ id: 'contoso', datasets }], library: {}, records: {} });
    const state = merge(started);
    // Only the row of a file is filled: a row of another dataset stays as it is.
    const expected = options.patchRows ? ['Merged', 'T', 'Merged'] : ['T', 'T', undefined];
    const [both] = state.tables.x_place;
    assert.deepEqual([both.x_name, both.x_code, both.x_kind], expected);
    takeBackDatasets(state, ['t'], {});
    const alone = merge(plainState({}));
    const rows = state.tables.x_place.map(({ versionnumber: _version, ...kept }) => kept);
    assert.deepEqual(rows, alone.tables.x_place);
    assert.deepEqual(
      state.provenance.datasetSliceDetails.mine.added.supplied,
      alone.provenance.datasetSliceDetails.mine.added.supplied,
    );
  }
});

test('what a person changed in a rule, permission or persona stays until a dataset that has it is refreshed', async (t) => {
  const data = accessData();
  const sequence = await datasetSequence(t, data);
  await sequence.start([P, Q], {
    async work(app) {
      const next = app.store.snapshot();
      next.plugins.find(({ id }) => id === 'shared-rule').set = { x_kind: 'mine' };
      next.plugins.push(rule('my-rule', 'mine'));
      next.personaCatalog.personas.find(({ key }) => key === 'shared').label = 'Mine';
      next.personaCatalog.personas = next.personaCatalog.personas.filter(({ key }) => key !== 'q-own');
      await app.store.replaceState(next);
    },
  });
  const look = () => {
    const { plugins, personaCatalog } = sequence.kept.access;
    return [
      plugins.map(({ id, set }) => [id, set.x_kind]),
      Object.fromEntries(personaCatalog.personas.map(({ key, label }) => [key, label])),
    ];
  };
  const rules = [
    ['p-rule', 'p'],
    ['shared-rule', 'mine'],
    ['q-rule', 'q'],
    ['my-rule', 'mine'],
  ];
  await sequence.start([P, Q], { refresh: ['q'] });
  assert.deepEqual(look(), [rules, { shared: 'Mine', 'p-own': 'p', 'q-own': 'q' }]);
  await sequence.start([P, Q], { refresh: ['p'] });
  rules[1] = ['shared-rule', 'p'];
  assert.deepEqual(look(), [rules, { shared: 'p', 'p-own': 'p', 'q-own': 'q' }]);
});

test('a web role that two datasets grant stays until both lost it', async () => {
  const roleId = recordId(50);
  const portal = { records: [{ kind: 'webrole', id: roleId, name: 'Reviewer' }] };
  const people = {
    mappings: { contact: { idColumn: 'contactid' } },
    tables: { contact: [{ contactid: recordId(1), statecode: 0 }] },
  };
  const granting = { ...people, personaRoles: [{ contactId: recordId(1), roles: ['Reviewer'] }] };
  const datasets = { p: granting, q: granting };
  const sources = { packs: [{ id: 'contoso', datasets }], library: {}, portal };
  const state = plainState({});
  await applyStartupDatasets(state, [itemOf('p'), itemOf('q')], sources);
  const roles = [{ contactId: recordId(1), roleId }];
  assert.deepEqual(state.simulator.contactRoles, roles);
  datasets.p = people;
  await refreshDataset(state, itemOf('p'), sources);
  assert.deepEqual(state.simulator.contactRoles, roles);
  datasets.q = people;
  await refreshDataset(state, itemOf('q'), sources);
  assert.deepEqual(state.simulator.contactRoles, []);
});

test('the definition of a table that a dataset introduced is updated by every refresh', async () => {
  const datasets = {};
  const sources = { packs: [{ id: 'contoso', datasets }], library: {} };
  const state = plainState({});
  for (const label of ['One', 'Two', 'Three']) {
    datasets.p = { mappings: { x_place: { idColumn: 'x_placeid', displayName: label } }, tables: {} };
    if (label === 'One') await applyStartupDatasets(state, [itemOf('p')], sources);
    else await refreshDataset(state, itemOf('p'), sources);
    assert.equal(state.mappings.x_place.displayName, label);
  }
});
