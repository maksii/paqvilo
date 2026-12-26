// @test-kind observation: the order of grouped rows without an explicit order on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open35 group.*, open36 group.* and fetch.*, open37 as cited in fetchxml-engine.mjs); invented schema, not replay cases
// sortAppliedGroups and readsNameIndex in data.mjs for $apply, implicitAggregateOrder in fetchxml-engine.mjs for FetchXML: two
// own text or whole number groups order by the second and then the first, groups that include the row key keep the order the
// rows are read in (the clustered key), and a read of only the key and the name filtered by the name follows the name's index.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PART, WIDGET, fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

// Written out of order: the clustered order is by the last group of the key (01..05), the name order a, a, b, b, c.
const ROWS = [
  [3, 'b', 2],
  [1, 'a', 1],
  [4, 'a', 2],
  [2, 'b', 1],
  [5, 'c', 0],
];

async function groupsApi(t) {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.tables.part = ROWS.map(([n, name, rank]) => ({ partid: PART(n), name, rank, widgetid: WIDGET(1) }));
    },
  });
  return async (query) => {
    const answer = await get(`parts?${query}`);
    assert.equal(answer.status, 200, `${query}: ${answer.text}`);
    return answer.json.value;
  };
}
const ids = (rows, column = 'partid') => rows.map((row) => Number(row[column].slice(-2)));
const pairs = (rows, a, b) => rows.map((row) => `${row[a]}${row[b]}`);

test('$apply: two own groups order by the second, then the first', async (t) => {
  const read = await groupsApi(t);
  // open36 group.5: by rank and name, the names come first.
  assert.deepEqual(pairs(await read('$apply=groupby((rank,name))'), 'name', 'rank'), ['a1', 'a2', 'b1', 'b2', 'c0']);
  // The other way round, the ranks come first.
  assert.deepEqual(pairs(await read('$apply=groupby((name,rank))'), 'rank', 'name'), ['0c', '1a', '1b', '2a', '2b']);
  // open35 group.4: one group orders by itself.
  assert.deepEqual(
    (await read('$apply=groupby((rank))')).map((row) => row.rank),
    [0, 1, 2],
  );
});

test('$apply: groups that include the row key keep the order the rows are read in', async (t) => {
  const read = await groupsApi(t);
  // open35 group.0 to group.3, open36 group.0, .1, .4 and .7: whatever comes beside the key, the clustered order stays.
  for (const apply of [
    'groupby((partid))',
    'groupby((partid),aggregate($count as n))',
    'groupby((partid,rank))',
    'groupby((rank,partid))',
    'groupby((rank,partid),aggregate(rank with sum as s))',
    "filter(name ne 'z')/groupby((name,rank,partid),aggregate($count as n))",
  ])
    assert.deepEqual(ids(await read(`$apply=${apply}`)), [1, 2, 3, 4, 5], apply);
});

test("$apply: a read of only the key and the name, filtered by the name, follows the name's index", async (t) => {
  const read = await groupsApi(t);
  // open36 group.2 and group.3: by name, then by key.
  for (const apply of [
    "filter(name ne 'z')/groupby((name,partid))",
    "filter(name ne 'z')/groupby((partid,name),aggregate($count as n))",
    "filter(startswith(name,''))/groupby((partid))",
  ])
    assert.deepEqual(ids(await read(`$apply=${apply}`)), [1, 4, 2, 3, 5], apply);
  // Without a filter on the name the key's order stays.
  assert.deepEqual(ids(await read('$apply=groupby((partid,name))')), [1, 2, 3, 4, 5]);
});

test('FetchXML: two own groups order by the second, then the first; groups with the key keep the read order', async (t) => {
  const read = await groupsApi(t);
  const group = (name) => `<attribute name="${name}" alias="${name}_g" groupby="true" />`;
  const count = '<attribute name="partid" alias="n" aggregate="count" />';
  const like = `<filter><condition attribute="name" operator="like" value="%" /></filter>`;
  const aggregate = (body) => fetchXml(body, ' aggregate="true"', 'part');
  // open37: two whole number or text groups.
  assert.deepEqual(pairs(await read(aggregate(group('rank') + group('name') + count)), 'name_g', 'rank_g'), [
    'a1',
    'a2',
    'b1',
    'b2',
    'c0',
  ]);
  assert.deepEqual(pairs(await read(aggregate(group('name') + group('rank') + count)), 'rank_g', 'name_g'), [
    '0c',
    '1a',
    '1b',
    '2a',
    '2b',
  ]);
  // open36 fetch.rankKey, fetch.keyRank, fetch.rankKeyOnly: beside the key the read order stays.
  for (const body of [
    group('rank') + group('partid') + count + like,
    group('partid') + group('rank') + count + like,
    group('rank') + group('partid') + like,
  ])
    assert.deepEqual(ids(await read(aggregate(body)), 'partid_g'), [1, 2, 3, 4, 5], body);
  // open36 fetch.nameKey, fetch.key, fetch.keyOnly: the key, with or without the name, filtered by the name, follows the name.
  for (const body of [
    group('name') + group('partid') + count + like,
    group('partid') + count + like,
    group('partid') + like,
  ])
    assert.deepEqual(ids(await read(aggregate(body)), 'partid_g'), [1, 4, 2, 3, 5], body);
});
