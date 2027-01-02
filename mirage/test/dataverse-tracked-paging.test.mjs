// @test-kind contract: a client that follows the links of a tracked read ends with the table's own rows, whatever is written between two of its pages
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { decodeTrackedToken, encodeTrackedToken, trackedRowMark } from '../lib/dataverse-odata.mjs';
import { builtInKey } from '../lib/dataverse-elastic.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d7';
const SECRET = 'PAQVILO_TRACKED_PAGING_TEST_SECRET';
const id = (n) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// `seeded` rows have no version, as rows that something writes past the organization (start() takes the one they get there),
// `versioned` ones bring the given version.
function fixtureState({ seeded = 0, versioned = [] }) {
  const state = emptyState();
  const table = (name, extra = {}) => ({
    logicalName: name,
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    nameColumn: 'x_name',
    userConfigured: true,
    dataverseMetadata: { ChangeTrackingEnabled: true },
    fields: { x_name: { dataverseType: 'nvarchar' }, x_parentid: { dataverseType: 'lookup' } },
    relationships: {
      x_parent: {
        entity: 'x_item',
        many: false,
        from: 'x_parentid',
        to: 'x_itemid',
        cascade: { delete: 'RemoveLink' },
      },
    },
    ...extra,
  });
  state.mappings.x_item = table('x_item');
  state.mappings.x_part = table('x_part', { tableType: 'Elastic', ownership: 'UserOwned', relationships: {} });
  state.mappings.x_part.alternateKeys = [builtInKey('x_partid')];
  state.tables.x_item = [
    ...Array.from({ length: seeded }, (_, i) => ({ x_itemid: id(i + 1), x_name: `r${i + 1}` })),
    ...versioned.map((versionnumber, i) => ({
      x_itemid: id(seeded + i + 1),
      x_name: `r${seeded + i + 1}`,
      versionnumber,
    })),
  ];
  state.tables.x_part = Array.from({ length: seeded }, (_, i) => ({
    x_partid: id(i + 1),
    x_name: `r${i + 1}`,
    partitionid: 'p',
  }));
  return state;
}

async function start(t, rows) {
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState(rows) });
  await store.transact(() => {
    for (const table of ['x_item', 'x_part'])
      for (const row of store.state.tables[table].slice(0, rows.seeded ?? 0)) delete row.versionnumber;
  });
  const send = jsonRequests({ api, token });
  const written = async (...request) => {
    const answer = await send(...request);
    assert.ok(answer.status < 300, answer.text);
  };
  return {
    store,
    send,
    create: (n, body = {}) => written('POST', 'x_items', { x_itemid: id(n), x_name: `r${n}`, ...body }),
    rename: (n, name) => written('PATCH', `x_items(${id(n)})`, { x_name: name }),
    remove: (n) => written('DELETE', `x_items(${id(n)})`),
  };
}
const relative = (link) => link.replace(/^https?:\/\/[^/]+\/api\/data\/v9\.2\//, '');
const stored = ({ store }, table = 'x_item') =>
  Object.fromEntries(store.state.tables[table].map((row) => [row[`${table}id`], row.x_name]));

// A synchronizing client: `copy` is its table, `pages` what each page held and `between` runs before the named page.
function client(sim, table = 'x_item') {
  const copy = new Map();
  const follow = async (path, sizes, between = {}) => {
    const pages = [];
    let link = path;
    for (let number = 1; ; number += 1) {
      await between[number]?.();
      const size = [sizes].flat()[Math.min(number, [sizes].flat().length) - 1];
      const prefer = { prefer: `odata.track-changes,odata.maxpagesize=${size}` };
      const page = await sim.send('GET', link, undefined, prefer);
      assert.equal(page.status, 200, page.text);
      for (const row of page.json.value)
        if (row.reason === 'deleted') copy.delete(row.id);
        else copy.set(row[`${table}id`], row.x_name);
      pages.push(page.json.value.map((row) => (row.reason ? `-${Number(row.id.slice(-12))}` : row.x_name)));
      if (page.json['@odata.deltaLink'])
        return { pages, delta: relative(page.json['@odata.deltaLink']), copy: Object.fromEntries(copy) };
      link = relative(page.json['@odata.nextLink']);
      assert.ok(number < 40, 'the read ends');
    }
  };
  return { first: (sizes, between) => follow(`${table}s?$select=x_name`, sizes, between), delta: follow };
}
// The first read and the delta after it leave the client with the table, and the next delta with nothing.
async function assertComplete(sim, reader, read, table) {
  const delta = await reader.delta(read.delta, 100);
  const quiet = await reader.delta(delta.delta, 100);
  assert.deepEqual(quiet.pages, [[]]);
  assert.deepEqual(quiet.copy, stored(sim, table));
  return delta;
}

const TABLES = {
  'rows without a version': { seeded: 7 },
  'rows with a version': { versioned: [11, 12, 13, 14, 15, 16, 17] },
  'both, the first page inside the rows without one': { seeded: 5, versioned: [11, 12] },
  'both, the first page past the rows without one': { seeded: 2, versioned: [11, 12, 13, 14, 15] },
  'rows that share a version': { seeded: 1, versioned: [11, 12, 12, 12, 12, 13] },
};
const WRITES = {
  'an update of a delivered row': (sim) => sim.rename(1, 'changed'),
  'an update of the last delivered row': (sim) => sim.rename(3, 'changed'),
  'an update of a row to come': (sim) => sim.rename(6, 'changed'),
  'a delete of a delivered row': (sim) => sim.remove(1),
  'a delete of the last delivered row': (sim) => sim.remove(3),
  'a delete of a row to come': (sim) => sim.remove(6),
  'a create': (sim) => sim.create(0),
};
for (const [rows, table] of Object.entries(TABLES))
  for (const [write, run] of Object.entries(WRITES))
    test(`a first tracked read over ${rows} loses nothing to ${write} between its pages`, async (t) => {
      const sim = await start(t, table);
      const reader = client(sim);
      const read = await reader.first(3, { 2: () => run(sim) });
      await assertComplete(sim, reader, read);
    });

test('a first tracked read repeats no row when nothing is written, whatever its page sizes', async (t) => {
  const sim = await start(t, { seeded: 5, versioned: [11, 12, 12, 13] });
  const names = Array.from({ length: 9 }, (_, i) => `r${i + 1}`);
  for (const sizes of [1, 2, 4, [2, 3, 1], [3, 1, 2]])
    assert.deepEqual((await client(sim).first(sizes)).pages.flat(), names, `sizes ${sizes}`);
});

test('a first tracked read of an elastic table resumes after its last row', async (t) => {
  const sim = await start(t, { seeded: 5 });
  const reader = client(sim, 'x_part');
  const change = () => sim.send('PATCH', `x_parts(x_partid=${id(1)},partitionid='p')`, { x_name: 'changed' });
  const read = await reader.first(2, { 2: async () => assert.equal((await change()).text, '') });
  await assertComplete(sim, reader, read, 'x_part');
});

test('a tracked read of an elastic table keeps both rows that share a key in two partitions', async (t) => {
  const sim = await start(t, { seeded: 3 });
  sim.store.state.tables.x_part.push({ x_partid: id(2), x_name: 'r2 of q', partitionid: 'q' });
  const all = ['r1', 'r2', 'r2 of q', 'r3'];
  for (const size of [1, 2, 3]) {
    const reader = client(sim, 'x_part');
    const read = await reader.first(size);
    assert.deepEqual(read.pages.flat().sort(), all, `size ${size}`);
    const change = await sim.send('PATCH', `x_parts(x_partid=${id(2)},partitionid='q')`, { x_name: 'r2 of q' });
    assert.equal(change.text, '');
    assert.ok((await reader.delta(read.delta, size)).pages.flat().includes('r2 of q'));
  }
});

// @test-kind observation: recorded 2026-12-22, two runs: a delta over one key in two partitions of an elastic table
test('a delta of an elastic table tracks the row of each partition on its own, in the order of the changes', async (t) => {
  const sim = await start(t, { seeded: 2 });
  const { x_part } = sim.store.state.tables;
  for (const n of [1, 2]) x_part.push({ x_partid: id(n), x_name: `q${n}`, partitionid: 'q' });
  const reader = client(sim, 'x_part');
  const row = (n, partition) => `x_parts(x_partid=${id(n)},partitionid='${partition}')`;
  const remove = async (n, partition) => assert.equal((await sim.send('DELETE', row(n, partition))).status, 204);
  const rename = async (n, partition, x_name) =>
    assert.ok((await sim.send('PATCH', row(n, partition), { x_name })).status < 300);
  let { delta } = await reader.first(100);
  const changes = async (size = 100) => {
    const count = await sim.send('GET', `x_parts/$count?${/\$deltatoken=[^&]*/.exec(delta)[0]}`);
    const entries = [];
    for (let link = delta; link;) {
      const page = await sim.send('GET', link, undefined, { prefer: `odata.maxpagesize=${size}` });
      assert.equal(page.status, 200, page.text);
      entries.push(...page.json.value);
      if (page.json['@odata.deltaLink']) delta = relative(page.json['@odata.deltaLink']);
      link = page.json['@odata.nextLink'] && relative(page.json['@odata.nextLink']);
    }
    assert.equal(count.text.replace(/^\uFEFF/, ''), String(entries.length));
    return entries;
  };
  const named = (entries) =>
    entries.map((entry) => (entry.reason ? [entry.id, 'deleted'] : [entry.x_partid, entry.partitionid, entry.x_name]));

  // One partition's row is deleted and the other's changed: the key is in the answer twice, in the order it happened.
  await remove(1, 'p');
  await rename(1, 'q', 'changed');
  const first = await changes();
  assert.deepEqual(named(first), [
    [id(1), 'deleted'],
    [id(1), 'q', 'changed'],
  ]);
  assert.deepEqual(Object.keys(first[0]).sort(), ['@odata.context', 'id', 'reason']);
  // The row answers every column that has a value, although the tracked read selected one.
  const whole = (await sim.send('GET', 'x_parts')).json.value.find((part) => part.x_name === 'changed');
  assert.ok('modifiedon' in whole && 'versionnumber' in whole);
  assert.equal(whole._x_parentid_value, null);
  assert.deepEqual(first[1], Object.fromEntries(Object.entries(whole).filter(([, value]) => value !== null)));

  // Changed and then deleted in one partition: one entry. Page by page the answer is the same.
  await rename(2, 'p', 'changed');
  await rename(2, 'q', 'kept');
  await remove(2, 'p');
  assert.deepEqual(named(await changes(1)), [
    [id(2), 'q', 'kept'],
    [id(2), 'deleted'],
  ]);

  // Deleted in both partitions: two equal entries.
  await rename(2, 'p', 'again');
  await changes();
  await remove(2, 'q');
  await remove(2, 'p');
  const both = await changes();
  assert.equal(both.length, 2);
  assert.deepEqual(both[0], both[1]);
  assert.deepEqual(await changes(), []);
});

// @test-kind observation: recorded 2026-12-22, two runs: the columns of a changed entry and of a list with $select
test('a changed row of an elastic table keeps its owner, and a list with $select answers its version', async (t) => {
  const sim = await start(t, {});
  const row = `x_parts(x_partid=${id(1)},partitionid='p')`;
  const written = await sim.send('PATCH', row, { x_name: 'first' });
  assert.ok(written.status < 300, written.text);
  const { delta } = await client(sim, 'x_part').first(100);
  const owner = async () => (await sim.send('GET', row)).json._ownerid_value;
  const before = await owner();
  assert.ok(before);
  // The partition's row is replaced by an upsert: what the request leaves out is gone, but not the owner.
  assert.ok((await sim.send('PATCH', row, { x_name: 'changed' })).status < 300);
  assert.equal(await owner(), before);
  const [change] = (await sim.send('GET', delta)).json.value;
  assert.deepEqual(
    Object.keys(change)
      .filter((name) => !name.includes('@'))
      .sort(),
    [
      ...['_createdby_value', '_modifiedby_value', '_ownerid_value', '_owningbusinessunit_value', 'createdon'],
      ...['modifiedon', 'partitionid', 'versionnumber', 'x_name', 'x_partid'],
    ],
  );
  const { value } = (await sim.send('GET', `x_parts?$select=x_name&$filter=x_partid eq ${id(1)}`)).json;
  assert.deepEqual(
    value.map(({ '@odata.etag': etag, ...columns }) => columns),
    [{ x_name: 'changed', x_partid: id(1), versionnumber: change.versionnumber }],
  );
});

test('a tracked read of an elastic table keeps its place among the partitions of one key while rows are written', async (t) => {
  for (const sizes of [1, 2, [2, 1], [1, 3], [3, 2]]) {
    const sim = await start(t, { seeded: 1 });
    const partitions = ['b', 'c', 'd', 'e', 'f'];
    for (const partitionid of partitions)
      sim.store.state.tables.x_part.push({ x_partid: id(1), x_name: partitionid, partitionid });
    const read = await client(sim, 'x_part').first(sizes, {
      2: async () => {
        const change = await sim.send('PATCH', `x_parts(x_partid=${id(1)},partitionid='b')`, { x_name: 'changed' });
        assert.equal(change.text, '');
      },
    });
    const names = new Set(read.pages.flat());
    for (const name of ['r1', ...partitions.slice(1)]) assert.ok(names.has(name), `${name} with sizes ${sizes}`);
    assert.ok(names.has('b') || names.has('changed'), `sizes ${sizes}`);
  }
});

const DELTA_WRITES = {
  'an update of a delivered row': (sim) => sim.rename(1, 'again'),
  'an update of a row to come': (sim) => sim.rename(4, 'again'),
  'a delete of a delivered row': (sim) => sim.remove(1),
  'a delete of a row to come': (sim) => sim.remove(4),
  'a delete that removes the link of a delivered row': (sim) => sim.remove(8),
  'a create': (sim) => sim.create(20),
  'a deleted row that comes back': (sim) => sim.create(6),
};
for (const [write, run] of Object.entries(DELTA_WRITES))
  for (const [page, sizes] of [
    [2, 2],
    [3, 2],
    [2, [1, 3]],
    [4, [3, 1]],
  ])
    test(`a delta paged by ${sizes} loses nothing to ${write} before page ${page}`, async (t) => {
      const sim = await start(t, { seeded: 8 });
      const reader = client(sim);
      const { delta } = await reader.first(100);
      for (const n of [1, 2, 3, 4]) await sim.rename(n, `v${n}`);
      await sim.send('PATCH', `x_items(${id(2)})`, { 'x_parent@odata.bind': `/x_items(${id(8)})` });
      for (const n of [5, 6, 7]) await sim.remove(n);
      const read = await reader.delta(delta, sizes, { [page]: () => run(sim) });
      await assertComplete(sim, reader, read);
    });

test('a delta pages changed rows in version order, then the deleted ones, and repeats none', async (t) => {
  const sim = await start(t, { seeded: 6 });
  const reader = client(sim);
  const { delta } = await reader.first(100);
  await sim.rename(1, 'first');
  await sim.rename(3, 'v3');
  await sim.rename(2, 'v2');
  await sim.rename(1, 'v1');
  for (const n of [6, 4, 5]) await sim.remove(n);
  const expected = ['v3', 'v2', 'v1', '-6', '-4', '-5'];
  assert.deepEqual((await reader.delta(delta, 2)).pages, [
    expected.slice(0, 2),
    expected.slice(2, 4),
    expected.slice(4),
  ]);
  for (const sizes of [1, 4, 6, [1, 4], [4, 1], [2, 3]])
    assert.deepEqual((await client(sim).delta(delta, sizes)).pages.flat(), expected, `sizes ${sizes}`);
});

test('a row changed again between the pages of a delta comes with the next delta', async (t) => {
  const sim = await start(t, { seeded: 4 });
  const reader = client(sim);
  const { delta } = await reader.first(100);
  for (const n of [1, 2, 3, 4]) await sim.rename(n, `v${n}`);
  const read = await reader.delta(delta, 2, {
    2: async () => {
      await sim.rename(1, 'v1b');
      await sim.rename(4, 'v4b');
    },
  });
  assert.deepEqual(read.pages, [['v1', 'v2'], ['v3']]);
  assert.deepEqual((await assertComplete(sim, reader, read)).pages, [['v1b', 'v4b']]);
});

test('a tracked cookie names a row its version does not single out, and a plain version otherwise', () => {
  const cookie = (last) => encodeTrackedToken({ pageNumber: 2, table: 'x_item', max: 40, last });
  assert.deepEqual(decodeTrackedToken(cookie(17)), { pageNumber: 2, max: 40, last: 17 });
  for (const [version, key, partition] of [
    [null, id(5)],
    ['17', id(5)],
    ['17', 'a:b'],
    ['17', id(5), 'west: 50% é'],
  ])
    assert.deepEqual(decodeTrackedToken(cookie(trackedRowMark(version, key, partition))).row, {
      version: version ?? '',
      id: key,
      partition: partition ?? '',
    });
  // A number no server wrote names no row.
  for (const last of ['9'.repeat(21), '9'.repeat(400)]) assert.equal(decodeTrackedToken(cookie(last)).row, undefined);
});

test('a tracked page distinguishes case-sensitive partitions with the same key and version', async (t) => {
  const sim = await start(t, {});
  const names = ['west', 'WEST', 'West', 'west ', 'é', 'e', 'none', 'empty'];
  for (const x_name of names) {
    const partitionid = x_name === 'none' ? null : x_name === 'empty' ? '' : x_name;
    sim.store.state.tables.x_part.push({ x_partid: id(1), x_name, partitionid, versionnumber: 7 });
  }
  for (const size of [1, 2, 4, [3, 1, 2]]) {
    const { pages } = await client(sim, 'x_part').first(size);
    assert.equal(pages.flat().length, names.length, `size ${size}`);
    assert.deepEqual(new Set(pages.flat()), new Set(names), `size ${size}`);
  }
});

test('elastic delta pages observe the same cap as the first tracked collection', async (t) => {
  const sim = await start(t, {});
  const reader = client(sim, 'x_part');
  const { delta } = await reader.first(900);
  await sim.store.transact(() => {
    for (let n = 1; n <= 501; n++)
      sim.store.createRecord('x_part', { x_partid: id(n), partitionid: 'p', x_name: 'r' + n }, { admin: true });
  });
  const result = await reader.delta(delta, 900);
  assert.deepEqual(
    result.pages.map((page) => page.length),
    [500, 1],
  );
  assert.equal(new Set(result.pages.flat()).size, 501);
});

test('direct upserts of a legacy elastic row assign new versions tracked only in that partition', async (t) => {
  const sim = await start(t, { seeded: 1 });
  const { store } = sim;
  store.state.tables.x_part.push({ x_partid: id(1), x_name: 'other', partitionid: 'q' });
  const reader = client(sim, 'x_part');
  let { delta } = await reader.first(1);
  for (const x_name of ['replaced', 'again']) {
    const next = store.state.rowVersion + 1;
    const { row } = await store.upsert('x_part', id(1), { x_name, partitionid: 'p' }, { admin: true });
    assert.equal(row.versionnumber, next);
    assert.equal(store.state.tables.x_part[1].versionnumber, undefined);
    const read = await reader.delta(delta, 1);
    assert.deepEqual(read.pages, [[x_name]]);
    delta = read.delta;
  }
});
