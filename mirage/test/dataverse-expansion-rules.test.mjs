// @test-kind observation: Dataverse Web API v9.2 $expand merging, nested refusals, child links and held child columns, recorded 2026-12-17 (runs open7, open20, open22, open24, q17w-s7; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, MAKER, WIDGET, PART } from './support/dataverse-query-rules.mjs';

// The answer with the service root left out of its JSON, as the recordings show it.
async function rulesApi(t, options) {
  const { get } = await queryRulesApi(t, options);
  return async (path, headers) => {
    const answer = await get(path, headers);
    return { ...answer, json: answer.json && JSON.parse(answer.text) };
  };
}
const W1 = "widgets?$select=name&$filter=name eq 'w1'";

// A self-referencing many-to-many navigation between widgets, as the recorded peers.
const withPeers = (s) => {
  s.mappings.widget.relationships.widget_peers = {
    entity: 'widget',
    from: 'widgetid',
    to: 'widgetid',
    many: true,
    intersect: { entity: 'widget_peer', from: 'widgetidone', to: 'widgetidtwo' },
  };
  const toWidget = { dataverseType: 'lookup', targets: ['widget'] };
  s.mappings.widget_peer = {
    logicalName: 'widget_peer',
    entitySet: 'widget_peers',
    idColumn: 'widget_peerid',
    fields: { widgetidone: toWidget, widgetidtwo: toWidget },
  };
  s.tables.widget_peer = [
    { widget_peerid: '81000000-0000-4000-8000-000000000001', widgetidone: WIDGET(1), widgetidtwo: WIDGET(2) },
  ];
};

// open24 twice.000, twice.002, twice.004, twice.008
test('a navigation named twice is one expansion: later columns first, the filter of the first dropped', async (t) => {
  const get = await rulesApi(t);
  const lookup = await get(`${W1}&$expand=makerid($select=name),makerid($select=region)`);
  assert.equal(lookup.json['@odata.context'], '$metadata#widgets(name,makerid(region,name))');
  assert.deepEqual(lookup.json.value[0].makerid, { makerid: MAKER(1), name: 'Acme', region: 'North' });
  const refs = await get(`${W1}&$expand=makerid/$ref,makerid/$ref`);
  assert.equal(refs.json['@odata.context'], '$metadata#widgets(name,makerid,makerid/$ref())');
  assert.deepEqual(refs.json.value[0].makerid, { '@odata.id': `makers(${MAKER(1)})` });
  const parts = await get(`${W1}&$expand=widget_parts($select=name;$filter=rank eq 1),widget_parts($select=rank)`);
  assert.equal(parts.json['@odata.context'], '$metadata#widgets(name,widget_parts(rank,name))');
  assert.deepEqual(
    parts.json.value[0].widget_parts.map((part) => [part.name, part.rank]),
    [
      ['p1', 1],
      ['p2', 2],
    ],
  );
});

// open7 joined.twoNested.1, q17w-s7 s.options.nested.1.expand-chain, open5 nested.peers.none
test('a collection below many-to-many peers is refused under the first nested navigation of the query', async (t) => {
  const get = await rulesApi(t, { configure: withPeers });
  const refused = (name) => [
    400,
    `The navigation property '${name}' cannot be expanded. Only many-to-one relationships are supported for nested expansion.`,
  ];
  const errorOf = (answer) => [answer.status, answer.json.error.message];
  assert.deepEqual(
    errorOf(await get('widgets?$select=name&$expand=widget_peers($select=name;$expand=widget_parts($select=name))')),
    refused('widget_parts'),
  );
  assert.deepEqual(
    errorOf(
      await get(
        'widgets?$select=name&$expand=widget_parts($select=name;$expand=widgetid($select=name)),widget_peers($select=name;$expand=widget_parts($select=name))',
      ),
    ),
    refused('widgetid'),
  );
  assert.deepEqual(
    errorOf(
      await get(
        'widgets?$select=name&$orderby=name&$expand=widget_parts($select=name;$orderby=name;$expand=widgetid($select=name;$expand=widget_peers($select=name;$orderby=name)))',
      ),
    ),
    refused('widgetid'),
  );
  // A row reads them.
  const row = await get(
    `widgets(${WIDGET(1)})?$select=name&$expand=widget_peers($select=name;$expand=widget_parts($select=name))`,
  );
  assert.equal(row.status, 200);
  assert.deepEqual(
    row.json.widget_peers.map((peer) => peer.name),
    ['w2'],
  );
});

// @test-kind observation: Dataverse Web API v9.2 GET with a many-to-many expansion beside, above and below other expansions on default tables, collection and keyed reads, captured 2026-12-22
test('a many-to-many expansion is read beside nested lookups and refused where a collection nests', async (t) => {
  const get = await rulesApi(t, {
    configure: (s) => {
      const toMaker = { dataverseType: 'lookup', targets: ['maker'] };
      s.mappings.maker.fields.parentmakerid = toMaker;
      s.mappings.maker.relationships.parentmakerid = {
        entity: 'maker',
        from: 'parentmakerid',
        to: 'makerid',
        many: false,
      };
      s.tables.maker[0].parentmakerid = MAKER(2);
      s.mappings.tag.fields.ownermakerid = toMaker;
      s.mappings.tag.relationships = {
        ownermakerid: { entity: 'maker', from: 'ownermakerid', to: 'makerid', many: false },
      };
    },
  });
  const tags = 'widget_tags($select=name)';
  const lookups = 'makerid($select=name;$expand=parentmakerid($select=name))';
  const collection = 'widget_parts($select=name;$expand=widgetid($select=name))';
  const read = (expand, path = 'widgets?$top=1&') => get(`${path}$select=name&$expand=${expand}`);
  const flat = (await read(tags)).json.value[0];
  for (const [expand, order] of [
    [`${tags},${lookups}`, ['widget_tags', 'widget_tags@odata.nextLink', 'makerid']],
    [`${lookups},${tags}`, ['makerid', 'widget_tags', 'widget_tags@odata.nextLink']],
  ]) {
    const answer = await read(expand);
    assert.equal(answer.status, 200, answer.text);
    const [row] = answer.json.value;
    assert.deepEqual(
      Object.keys(row).filter((key) => order.includes(key)),
      order,
    );
    assert.equal(row.makerid.parentmakerid.name, 'Bolt');
    assert.deepEqual(row.widget_tags, flat.widget_tags);
    assert.equal(row.widget_tags.length, 1);
    assert.equal(row['widget_tags@odata.nextLink'], flat['widget_tags@odata.nextLink']);
  }
  const nestedBelowTags = 'widget_tags($select=name;$expand=ownermakerid($select=name))';
  for (const expand of [`${tags},${lookups}`, nestedBelowTags])
    assert.equal((await read(expand, `widgets(${WIDGET(1)})?`)).status, 200);
  const refused = async (expand, name, verb = 'cannot', path = undefined) => {
    const { status, json } = await read(expand, path);
    assert.deepEqual(
      [status, json.error.code, json.error.message],
      [
        400,
        '0x80060888',
        `The navigation property '${name}' ${verb} be expanded. Only many-to-one relationships are supported for nested expansion.`,
      ],
    );
  };
  await refused(`${tags},${collection}`, 'widgetid');
  await refused(`${collection},${tags}`, 'widgetid');
  await refused(nestedBelowTags, 'ownermakerid');
  await refused(`maker_widgets($select=name;$expand=${tags})`, 'widget_tags', 'cannot', 'makers?$top=1&');
  await refused(`widgetid($select=name;$expand=${tags})`, 'widget_tags', "can't", 'parts?$top=1&');
});

// q17w-s7 p.single.116, open20 star.002
test('child collections link their next page by how they were expanded', async (t) => {
  const get = await rulesApi(t);
  // The related rows of a row name no next page of the collections they expand, in full metadata too.
  const related = await get(
    `makers(${MAKER(1)})/maker_widgets?$select=name&$orderby=name&$expand=widget_parts($select=name;$orderby=name)`,
    { accept: 'application/json;odata.metadata=full' },
  );
  assert.equal(related.status, 200);
  assert.deepEqual(
    related.json.value.map((widget) => widget.widget_parts.length),
    [2, 1],
  );
  assert.equal(related.text.includes('widget_parts@odata.nextLink'), false);
  // A collection a star brings along links to its row alone.
  const star = await get('widgets?$top=1&$select=name&$expand=*');
  assert.equal(star.json.value[0]['widget_parts@odata.nextLink'], `widgets(${WIDGET(1)})`);
  assert.equal(star.json.value[0]['widget_tags@odata.nextLink'], `widgets(${WIDGET(1)})`);
});

// open22 items.012, items.021, items.024
test('children of a list keep the columns their first row holds a value for', async (t) => {
  const get = await rulesApi(t, { configure: (s) => (s.tables.part[0].rank = null) });
  const keys = (answer) => answer.json.value[0].widget_parts.map((part) => Object.keys(part));
  // The first child has no rank, so no child shows one.
  const held = await get(`${W1}&$expand=widget_parts($select=widgetid;$expand=widgetid)`);
  assert.deepEqual(
    held.json.value[0].widget_parts.map((part) => part.partid),
    [PART(1), PART(2)],
  );
  for (const columns of keys(held)) assert.equal(columns.includes('rank'), false);
  // Below a nested expansion with its own columns the children carry no etag and no lookup value.
  const nested = await get(`${W1}&$expand=widget_parts($select=name;$expand=widgetid($select=*))`);
  assert.deepEqual(keys(nested), [
    ['name', 'partid', 'widgetid'],
    ['name', 'partid', 'widgetid'],
  ]);
  // An ordered and filtered child page shows its order column.
  const ordered = await get(`${W1}&$expand=widget_parts($select=name;$top=1;$orderby=rank desc;$filter=rank ne null)`);
  assert.deepEqual(ordered.json.value[0].widget_parts, [
    {
      '@odata.etag': ordered.json.value[0].widget_parts[0]['@odata.etag'],
      _widgetid_value: WIDGET(1),
      name: 'p2',
      partid: PART(2),
      rank: 2,
    },
  ]);
});
