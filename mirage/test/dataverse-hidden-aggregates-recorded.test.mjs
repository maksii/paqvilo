// @test-kind observation: the expected values are the answers of the Dataverse Web API to a caller without read on the columns and to an administrator, recorded 2026-12-23, two runs
// Text, whole number, decimal and money columns hidden by column security: comparisons, lambdas, aggregates, groups through a
// lookup, the base amount of a money column and the order of nested expansions. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { metadataComponentId } from '../lib/dataverse-metadata.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `77777777-7777-4777-8777-000000000${n}`;
const text = { dataverseType: 'nvarchar' };
const column = (dataverseType) => ({ dataverseType });
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const children = (entity, from, to) => ({ entity, from, to, many: true });
const parent = (entity, from, to) => ({ entity, from, to, many: false });
const table = (logicalName, entitySet, fields, relationships) => ({
  logicalName,
  entitySet,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, x_code: text, ...fields },
  relationships,
});
const mappings = {
  x_box: table(
    'x_box',
    'x_boxes',
    {},
    {
      x_items: children('x_item', 'x_boxid', 'x_box'),
      x_links: {
        ...children('x_item', 'x_boxid', 'x_itemid'),
        intersect: { entity: 'x_box_item', from: 'x_boxid', to: 'x_itemid' },
      },
    },
  ),
  x_box_item: {
    logicalName: 'x_box_item',
    entitySet: 'x_box_items',
    idColumn: 'x_box_itemid',
    fields: { x_boxid: column('uniqueidentifier'), x_itemid: column('uniqueidentifier') },
  },
  x_item: table(
    'x_item',
    'x_items',
    { x_secret: secured('nvarchar'), x_num: secured('int'), x_only: secured('int'), x_box: lookup('x_box') },
    { x_parts: children('x_part', 'x_itemid', 'x_item'), x_box: parent('x_box', 'x_box', 'x_boxid') },
  ),
  x_part: table(
    'x_part',
    'x_parts',
    {
      x_kind: text,
      x_secret: secured('nvarchar'),
      x_num: secured('int'),
      x_dec: secured('decimal'),
      x_mon: secured('money'),
      // The metadata of a base amount never says that it is secured.
      x_mon_base: column('money'),
      x_item: lookup('x_item'),
    },
    { x_item: parent('x_item', 'x_item', 'x_itemid') },
  ),
};
const reference = (n, logical_name) => (n == null ? null : { id: id(n), logical_name });
const ITEMS = [
  ['I1', 'y', 'Delta'],
  ['I2', 'x', 'Alpha'],
  ['I3', 'y', null],
  ['I4', 'x', 'Beta'],
].map(([x_name, x_code, x_secret], index) => ({
  x_itemid: id(200 + index),
  x_name,
  x_code,
  x_secret,
  x_num: 1000 + index,
  x_only: 1,
  x_box: reference(100, 'x_box'),
}));
// Name, code, kind, text, number, item. K6 has no item, I4 no part.
const PARTS = [
  ['K1', 'x', 'a', 'Gamma', 30, 200],
  ['K2', 'z', 'b', 'Alpha', 10, 200],
  ['K3', 'z', 'a', null, null, 200],
  ['K4', 'x', 'b', 'Alpha', 7, 201],
  ['K5', 'x', 'a', 'Mu', 9, 202],
  ['K6', 'z', 'b', 'Rho', 53, null],
].map(([x_name, x_code, x_kind, x_secret, number, item], index) => ({
  x_partid: id(300 + index),
  x_name,
  x_code,
  x_kind,
  x_secret,
  x_num: number,
  x_dec: number && number + 0.5,
  x_mon: number && number * 2,
  x_mon_base: number && number * 2,
  x_item: reference(item, 'x_item'),
}));

const SHARED_APP = '88888888-8888-4888-8888-888888888881';

let organization;
// The user of the caller with field shares, and the MetadataId a share names a column by.
async function sharingFacts() {
  const { store } = organization;
  const { body } = await organization.call('admin', 'GET', 'systemusers?$select=systemuserid,applicationid');
  const shared = body.value.find((user) => user.applicationid === SHARED_APP).systemuserid;
  const { organizationid } = store.state.tables.organization[0];
  return {
    principals: { shared },
    metadata: (name) => metadataComponentId(organizationid, 'attribute', 'x_part', name, store.state.mappings),
  };
}
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_HIDDEN_AGGREGATES',
    mappings,
    apps: {
      admin: APPS.admin,
      none: { appId: '88888888-8888-4888-8888-888888888880', role: 'System Customizer' },
      shared: { appId: SHARED_APP, role: 'System Customizer' },
    },
  });
  const { store } = organization;
  const { principals, metadata } = await sharingFacts();
  await store.transact(() => {
    Object.assign(store.state.tables, {
      x_box: [{ x_boxid: id(100), x_name: 'B1', x_code: 'b' }],
      x_item: ITEMS,
      x_part: PARTS,
      x_box_item: [200, 201, 202, 203].map((item, index) => ({
        x_box_itemid: id(400 + index),
        x_boxid: id(100),
        x_itemid: id(item),
      })),
    });
    // One caller reads the four columns of K1 through field shares, and no other row.
    ['x_secret', 'x_num', 'x_dec', 'x_mon'].forEach((name, index) => {
      store.state.tables.principalobjectattributeaccess.push({
        principalobjectattributeaccessid: id(500 + index),
        objectid: { id: id(300), logical_name: 'x_part' },
        attributeid: metadata(name),
        principalid: { id: principals.shared, logical_name: 'systemuser' },
        readaccess: true,
        updateaccess: false,
      });
    });
  });
});
after(() => organization?.close());

const q = encodeURIComponent;
const BOTH = ['none', 'admin'];
async function read(who, route) {
  const { status, body } = await organization.call(who, 'GET', route);
  assert.equal(status, 200, `${who} ${route}: ${JSON.stringify(body)}`);
  return body;
}
async function refused(who, route, expected) {
  const { status, body } = await organization.call(who, 'GET', route);
  assert.deepEqual([status, body?.error?.code, body?.error?.message], expected, `${who} ${route}`);
}
const plain = (rows) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.includes('@'))));
const namesOf = (rows) => rows.map((row) => row.x_name).join();
const where = async (who, set, filter) =>
  namesOf((await read(who, `${set}?$select=x_name&$filter=${q(filter)}`)).value);
const apply = (steps) => `x_parts?$apply=${q(steps)}`;
const applied = async (who, steps) => plain((await read(who, apply(steps))).value);
const fetch = (inner) =>
  `x_parts?fetchXml=${q(`<fetch aggregate="true"><entity name="x_part">${inner}</entity></fetch>`)}`;
const aggregate = (name, method, alias = 'n') => `<attribute name="${name}" alias="${alias}" aggregate="${method}"/>`;
const fetched = async (who, inner) => plain((await read(who, fetch(inner))).value);
const TEXT_EXTREME = [400, '0x8004112f', 'Aggregate MAX or MIN is not supported for attribute of type nvarchar.'];
const MONEY_COUNT = [
  400,
  '0x80060888',
  'The property provided was of type System.Int32, when the expected was of type Microsoft.Xrm.Sdk.Money',
];
const NESTED_ORDER = [
  400,
  '0x80060888',
  'Only $select and $filter clause can be provided while doing $expand on many-to-one relationship or nested one-to-many relationship.',
];

test('a comparison with a hidden column is met by no row, and the visible parts of a condition count', async () => {
  for (const [filter, names] of [
    ["not (x_secret eq 'Alpha')", ''],
    ['not (x_num gt 5)', ''],
    ["x_secret eq 'Alpha' or x_code eq 'x'", 'K1,K4,K5'],
    ["not (x_secret eq 'Alpha' and x_code eq 'x')", 'K2,K3,K6'],
  ])
    assert.equal(await where('none', 'x_parts', filter), names, filter);
});

test('any and all answer alike for every condition on a hidden column', async () => {
  for (const condition of [
    "p/x_secret eq 'Alpha'",
    "p/x_secret ne 'Alpha'",
    'p/x_secret eq null',
    'p/x_secret ne null',
    "contains(p/x_secret,'a')",
    "not contains(p/x_secret,'a')",
    "startswith(p/x_secret,'A')",
    'p/x_num gt 5',
    'p/x_num le 5',
    'p/x_num eq null',
  ])
    for (const [lambda, names] of [
      [`x_parts/any(p:${condition})`, ''],
      [`not x_parts/any(p:${condition})`, 'I1,I2,I3,I4'],
      [`x_parts/all(p:${condition})`, 'I1,I2,I3'],
      [`not x_parts/all(p:${condition})`, ''],
    ])
      assert.equal(await where('none', 'x_items', lambda), names, lambda);
});

test('a visible column beside a hidden one decides any and all', async () => {
  const hidden = "p/x_secret eq 'Alpha'";
  const visible = "p/x_code eq 'x'";
  for (const [lambda, names] of [
    [`any(p:${hidden} and ${visible})`, ''],
    [`any(p:${hidden} or ${visible})`, 'I1,I2,I3'],
    [`all(p:${hidden} or ${visible})`, 'I1,I2,I3'],
    [`all(p:${hidden} and ${visible})`, 'I2,I3'],
  ])
    assert.equal(await where('none', 'x_items', `x_parts/${lambda}`), names, lambda);
});

test('all and its negation leave out a row without related rows', async () => {
  for (const who of BOTH) {
    assert.equal(await where(who, 'x_items', "x_parts/all(p:p/x_code eq 'x')"), 'I2,I3', who);
    assert.equal(await where(who, 'x_items', "not x_parts/all(p:p/x_code eq 'x')"), 'I1', who);
  }
  assert.equal(await where('admin', 'x_items', "not x_parts/all(p:p/x_secret eq 'Alpha')"), 'I1,I3');
});

test('an aggregate over a hidden number is 0 for a whole number and absent for the other types', async () => {
  for (const [name, value] of [
    ['x_num', { n: 0 }],
    ['x_dec', {}],
    ['x_mon', {}],
    ['x_mon_base', {}],
  ]) {
    for (const method of ['min', 'max', 'sum', 'average'])
      assert.deepEqual(await applied('none', `aggregate(${name} with ${method} as n)`), [value], `${name} ${method}`);
    for (const method of ['min', 'max', 'sum', 'avg'])
      assert.deepEqual(await fetched('none', aggregate(name, method)), [value], `${name} ${method}`);
  }
  for (const name of ['x_num', 'x_dec']) {
    assert.deepEqual(await applied('none', `aggregate(${name} with countdistinct as n)`), [{ n: 0 }], name);
    assert.deepEqual(await fetched('none', aggregate(name, 'countcolumn')), [{ n: 0 }], name);
    assert.deepEqual(await fetched('none', aggregate(name, 'count')), [{ n: 6 }], name);
  }
  assert.deepEqual(await applied('none', 'aggregate(x_dec with sum as s,$count as n)'), [{ n: 6 }]);
  // The administrator's average of whole numbers is cut off: 109 / 5.
  assert.deepEqual(await applied('admin', 'aggregate(x_num with average as n)'), [{ n: 21 }]);
  assert.deepEqual(await applied('admin', "filter(x_name eq 'none')/aggregate(x_num with max as n)"), [{ n: 0 }]);
});

test('hidden aggregates keep the visible filter and groups beside them', async () => {
  assert.deepEqual(
    await applied(
      'none',
      "filter(x_code eq 'x')/groupby((x_kind),aggregate(x_num with sum as s,x_dec with max as d,$count as n))",
    ),
    [
      { x_kind: 'a', s: 0, n: 2 },
      { x_kind: 'b', s: 0, n: 1 },
    ],
  );
  assert.deepEqual(await applied('none', "filter(x_secret eq 'Alpha')/aggregate(x_num with sum as s,$count as n)"), [
    { s: 0, n: 0 },
  ]);
  const kinds = '<attribute name="x_kind" alias="k" groupby="true"/>';
  assert.deepEqual(
    await fetched('none', `${kinds}${aggregate('x_num', 'sum', 's')}<order alias="s" descending="true"/>`),
    [
      { k: 'a', s: 0 },
      { k: 'b', s: 0 },
    ],
  );
});

test('the refusals of an aggregate by its type or alias are the same for every caller', async () => {
  for (const who of BOTH) {
    for (const method of ['min', 'max']) {
      await refused(who, apply(`aggregate(x_secret with ${method} as n)`), TEXT_EXTREME);
      await refused(who, fetch(aggregate('x_secret', method)), TEXT_EXTREME);
    }
    await refused(who, apply('aggregate(x_mon with countdistinct as n)'), MONEY_COUNT);
    for (const method of ['count', 'countcolumn']) await refused(who, fetch(aggregate('x_mon', method)), MONEY_COUNT);
    for (const steps of [
      'aggregate(x_num with sum as s)',
      'groupby((x_kind),aggregate(x_num with sum as s))',
      'groupby((x_secret),aggregate($count as s))',
    ])
      await refused(who, `${apply(steps)}&$orderby=s`, [
        501,
        '0x8006088a',
        'The query node SingleValueOpenPropertyAccess is not supported',
      ]);
  }
});

test('a hidden column is one group, alone, beside a visible column and through a lookup', async () => {
  const kinds = [{ x_kind: 'a' }, { x_kind: 'b' }];
  for (const name of ['x_secret', 'x_num', 'x_dec', 'x_mon', 'x_mon_base']) {
    assert.deepEqual(await applied('none', `groupby((${name}))`), [{}], name);
    assert.deepEqual(await applied('none', `groupby((${name}),aggregate($count as n))`), [{ n: 6 }], name);
    assert.deepEqual(await applied('none', `groupby((${name},x_kind))`), kinds, name);
  }
  assert.deepEqual(await applied('none', 'groupby((x_item/x_secret))'), [{}]);
  // A part without an item is in no group, whoever asks.
  assert.deepEqual(await applied('none', 'groupby((x_item/x_secret),aggregate($count as n))'), [{ n: 5 }]);
  assert.deepEqual(await applied('admin', 'groupby((x_item/x_secret),aggregate($count as n))'), [
    { n: 1 },
    { x_item_x_secret: 'Alpha', n: 1 },
    { x_item_x_secret: 'Delta', n: 3 },
  ]);
  assert.deepEqual(await applied('none', 'groupby((x_item/x_code),aggregate(x_num with sum as s))'), [
    { x_item_x_code: 'x', s: 0 },
    { x_item_x_code: 'y', s: 0 },
  ]);
});

test('an aggregate through a lookup reads the column of that name of the table itself', async () => {
  for (const [method, value] of [
    ['sum', 109],
    ['max', 53],
  ]) {
    const steps = `aggregate(x_item/x_num with ${method} as v)`;
    assert.deepEqual(await applied('admin', steps), [{ v: value }], method);
    assert.deepEqual(await applied('none', steps), [{ v: 0 }], method);
  }
});

test('FetchXML groups and counts a hidden column of a link-entity as without a value', async () => {
  const linked = (inner) =>
    `<link-entity name="x_item" from="x_itemid" to="x_item" alias="i"><attribute name="x_secret" alias="v" ${inner}/></link-entity>`;
  assert.deepEqual(await fetched('none', aggregate('x_partid', 'count') + linked('groupby="true"')), [{ n: 5 }]);
  for (const [inner, value] of [
    ['aggregate="count"', 5],
    ['aggregate="countcolumn"', 0],
    ['aggregate="countcolumn" distinct="true"', 0],
  ])
    assert.deepEqual(await fetched('none', linked(inner)), [{ v: value }], inner);
});

// @test-kind security: a condition through a lookup is asked of the related row, and one with a hidden column meets none, so the answer is the same for every hidden value (Dataverse Web API, recorded 2026-12-23, four runs)
test('a hidden column of a lookup meets no condition, and its negation takes every row', async () => {
  for (const condition of [
    "x_item/x_secret eq 'Alpha'",
    'x_item/x_secret eq null',
    'x_item/x_num gt 5',
    "contains(x_item/x_secret,'a')",
  ])
    assert.equal(await where('none', 'x_parts', condition), '', condition);
  for (const condition of [
    "x_item/x_secret ne 'Alpha'",
    'x_item/x_secret ne null',
    "not contains(x_item/x_secret,'a')",
    "not (x_item/x_secret eq 'Alpha')",
  ])
    assert.equal(await where('none', 'x_parts', condition), 'K1,K2,K3,K4,K5,K6', condition);
  // The administrator's rows include the one without a lookup.
  assert.equal(await where('admin', 'x_parts', "x_item/x_secret ne 'Alpha'"), 'K1,K2,K3,K5,K6');
  assert.equal(await where('admin', 'x_parts', 'x_item/x_secret ne null'), 'K1,K2,K3,K4,K6');
  assert.equal(await where('none', 'x_parts', "x_item/x_secret eq 'Alpha' or x_kind eq 'b'"), 'K2,K4,K6');
  for (const condition of ["x_secret ne 'Alpha'", "not (x_secret eq 'Alpha')", 'x_secret ne null'])
    assert.equal(await where('none', 'x_parts', condition), '', condition);
  const [part] = (await read('none', `x_parts?$top=1&$select=x_name&$expand=${q('x_item($select=x_name,x_secret)')}`))
    .value;
  assert.deepEqual([part.x_item.x_name, part.x_item.x_secret], ['I1', null]);
});

test('the children of a set keep the true order of a hidden number, and a second key decides elsewhere', async () => {
  const children = (options) => `$select=x_name&$expand=${q(`x_parts($select=x_name;${options})`)}`;
  for (const name of ['x_num', 'x_dec', 'x_mon'])
    for (const [direction, names] of [
      ['asc', 'K3,K2,K1'],
      ['desc', 'K1,K2,K3'],
    ])
      for (const who of BOTH) {
        const [item] = (await read(who, `x_items?${children(`$orderby=${name} ${direction}`)}`)).value;
        assert.equal(namesOf(item.x_parts), names, `${who} ${name} ${direction}`);
      }
  const [top] = (await read('none', `x_items?${children('$orderby=x_num desc,x_name;$top=2')}`)).value;
  assert.equal(namesOf(top.x_parts), 'K1,K2');
  const one = await read('none', `x_items(${id(200)})?${children('$orderby=x_num,x_name desc')}`);
  assert.equal(namesOf(one.x_parts), 'K3,K2,K1');
  for (const [order, names] of [
    ['x_num,x_name desc', 'K6,K5,K4,K3,K2,K1'],
    ['x_item/x_secret', 'K1,K2,K3,K4,K5,K6'],
    ['x_mon_base desc', 'K1,K2,K3,K4,K5,K6'],
  ])
    assert.equal(namesOf((await read('none', `x_parts?$select=x_name&$orderby=${q(order)}`)).value), names, order);
});

test('a many-to-many expansion of a set keeps the true order of a hidden column, one of a row ignores it', async () => {
  const links = (options) => `$select=x_name&$expand=${q(`x_links($select=x_name,x_secret;${options})`)}`;
  for (const [options, names] of [
    ['$orderby=x_secret', 'I3,I2,I4,I1'],
    ['$orderby=x_secret desc', 'I1,I4,I2,I3'],
    ['$orderby=x_num desc,x_name;$top=2', 'I4,I3'],
  ]) {
    const [box] = (await read('none', `x_boxes?${links(options)}`)).value;
    assert.equal(namesOf(box.x_links), names, options);
    assert.ok(box.x_links.every((item) => item.x_secret === null));
  }
  const one = await read('none', `x_boxes(${id(100)})?${links('$orderby=x_secret')}`);
  assert.equal(namesOf(one.x_links), 'I1,I2,I3,I4');
  const [filtered] = (await read('none', `x_boxes?${links("$filter=x_secret eq 'Alpha'")}`)).value;
  assert.deepEqual(filtered.x_links, []);
});

test('$orderby in the expansion of a lookup is refused for a set and ignored for one row', async () => {
  for (const name of ['x_secret', 'x_name'])
    for (const who of BOTH) {
      const options = `$select=x_name&$expand=${q(`x_item($select=x_name;$orderby=${name})`)}`;
      await refused(who, `x_parts?${options}`, NESTED_ORDER);
      assert.equal((await read(who, `x_parts(${id(300)})?${options}`)).x_item.x_name, 'I1');
    }
  for (const condition of ["eq 'Delta'", 'eq null']) {
    const options = `$select=x_name&$expand=${q(`x_item($select=x_name;$filter=x_secret ${condition})`)}`;
    assert.equal((await read('none', `x_parts(${id(300)})?${options}`)).x_item, null, condition);
  }
});

test('a nested expansion refuses $orderby for a set and reads empty collections for one row', async () => {
  const plainNested = q('x_items($select=x_name;$expand=x_parts($select=x_name))');
  for (const who of BOTH) {
    const [set] = (await read(who, `x_boxes?$select=x_name&$expand=${plainNested}`)).value;
    assert.deepEqual(
      set.x_items.map((item) => item.x_parts.length),
      [3, 1, 1, 0],
    );
    const one = await read(who, `x_boxes(${id(100)})?$select=x_name&$expand=${plainNested}`);
    assert.deepEqual(
      one.x_items.map((item) => item.x_parts.length),
      [0, 0, 0, 0],
    );
  }
  for (const nested of [
    'x_items($select=x_name;$expand=x_parts($select=x_name;$orderby=x_name))',
    'x_items($select=x_name;$orderby=x_name;$expand=x_parts($select=x_name))',
  ])
    for (const who of BOTH) {
      const options = `$select=x_name&$expand=${q(nested)}`;
      await refused(who, `x_boxes?${options}`, NESTED_ORDER);
      const box = await read(who, `x_boxes(${id(100)})?${options}`);
      assert.deepEqual(
        box.x_items.map((item) => [item.x_name, item.x_parts]),
        ['I1', 'I2', 'I3', 'I4'].map((name) => [name, []]),
      );
    }
});

test('a field share reveals its row in reads, conditions, groups, aggregates and orders, and no other row', async () => {
  const part = (await read('shared', 'x_parts?$select=x_secret,x_num,x_dec,x_mon,x_mon_base')).value.map((row) => [
    row.x_secret,
    row.x_num,
    row.x_dec,
    row.x_mon,
    row.x_mon_base,
  ]);
  const none = [null, null, null, null, null];
  assert.deepEqual(part, [['Gamma', 30, 30.5, 60, 60], none, none, none, none, none]);
  for (const [filter, names] of [
    ["x_secret eq 'Gamma'", 'K1'],
    ["x_secret ne 'Alpha'", 'K1'],
    ['x_secret ne null', 'K1'],
    ['x_num gt 5', 'K1'],
    ['x_secret eq null', ''],
  ])
    assert.equal(await where('shared', 'x_parts', filter), names, filter);
  assert.equal(await where('shared', 'x_items', 'x_parts/all(p:p/x_secret ne null)'), 'I1,I2,I3');
  assert.equal(await where('shared', 'x_items', "x_parts/any(p:p/x_secret eq 'Gamma')"), 'I1');
  const renamed =
    '<fetch><entity name="x_part"><attribute name="x_name"/><attribute name="x_secret" alias="s"/></entity></fetch>';
  assert.deepEqual(
    (await read('shared', `x_parts?fetchXml=${q(renamed)}`)).value.map((row) => row.s ?? null),
    ['Gamma', null, null, null, null, null],
  );
  assert.deepEqual(await applied('shared', 'groupby((x_secret),aggregate($count as n))'), [
    { n: 5 },
    { x_secret: 'Gamma', n: 1 },
  ]);
  const group = (alias) => `<attribute name="x_secret" alias="${alias}" groupby="true"/>`;
  for (const alias of ['g', 'x_secret'])
    assert.deepEqual(await fetched('shared', group(alias) + aggregate('x_partid', 'count')), [
      { n: 5 },
      { [alias]: 'Gamma', n: 1 },
    ]);
  for (const [name, value] of [
    ['x_num', 30],
    ['x_dec', 30.5],
    ['x_mon', 60],
  ]) {
    for (const method of ['min', 'max', 'sum', 'average'])
      assert.deepEqual(await applied('shared', `aggregate(${name} with ${method} as v,$count as n)`), [
        { v: value, n: 6 },
      ]);
    assert.deepEqual(await fetched('shared', aggregate(name, 'max')), [{ n: value }], name);
  }
  assert.deepEqual(await applied('shared', 'aggregate(x_num with countdistinct as n)'), [{ n: 1 }]);
  assert.deepEqual(await fetched('shared', aggregate('x_num', 'countcolumn')), [{ n: 1 }]);
  assert.deepEqual(await applied('shared', 'groupby((x_kind),aggregate(x_num with sum as s,x_dec with sum as d))'), [
    { x_kind: 'a', s: 30, d: 30.5 },
    { x_kind: 'b', s: 0 },
  ]);
  for (const [order, names] of [
    ['x_num', 'K2,K3,K4,K5,K6,K1'],
    ['x_num desc', 'K1,K2,K3,K4,K5,K6'],
  ])
    assert.equal(namesOf((await read('shared', `x_parts?$select=x_name&$orderby=${q(order)}`)).value), names, order);
});

const itemsWith = (inner) =>
  `x_items?fetchXml=${q(`<fetch aggregate="true"><entity name="x_item">${inner}</entity></fetch>`)}`;
const partsOf = (name, inner, type = 'inner') =>
  `<link-entity name="x_part" from="x_item" to="x_itemid" link-type="${type}" alias="p">${inner(name)}</link-entity>`;
const counts = (name) =>
  aggregate(name, 'count', 'c') +
  aggregate(name, 'countcolumn', 'cc') +
  `<attribute name="${name}" alias="cd" aggregate="countcolumn" distinct="true"/>`;
const amounts = (name) => ['min', 'max', 'sum', 'avg'].map((method) => aggregate(name, method, method)).join('');
const everything = (name) => counts(name) + amounts(name);
const total = (name) => aggregate(name, 'sum', 'v');
const linkedRows = async (who, inner) => plain((await read(who, itemsWith(inner))).value);
const zero = (c) => ({ c, cc: 0, cd: 0, min: 0, max: 0, sum: 0, avg: 0 });

test('every aggregate of a hidden whole number of a link-entity is 0, and a hidden decimal has only its counts', async () => {
  assert.deepEqual(await linkedRows('none', partsOf('x_num', everything)), [zero(5)]);
  assert.deepEqual(await linkedRows('none', partsOf('x_num', everything, 'outer')), [zero(6)]);
  assert.deepEqual(await linkedRows('admin', partsOf('x_num', everything)), [
    { c: 5, cc: 4, cd: 4, min: 7, max: 30, sum: 56, avg: 14 },
  ]);
  assert.deepEqual(await linkedRows('none', partsOf('x_dec', everything)), [{ c: 5, cc: 0, cd: 0 }]);
});

test('groups by a visible column keep the zeros of a link-entity, for a readable column without a row too', async () => {
  const names = '<attribute name="x_name" alias="name" groupby="true"/>';
  const grouped = (type) => names + partsOf('x_num', everything, type) + '<order alias="name"/>';
  const hidden = [
    { name: 'I1', ...zero(3) },
    { name: 'I2', ...zero(1) },
    { name: 'I3', ...zero(1) },
  ];
  assert.deepEqual(await linkedRows('none', grouped('inner')), hidden);
  assert.deepEqual(await linkedRows('none', grouped('outer')), [...hidden, { name: 'I4', ...zero(1) }]);
  assert.deepEqual((await linkedRows('admin', grouped('outer'))).at(-1), { name: 'I4', ...zero(1) });
  const ordered = (name) => `${total(name)}<order alias="v" descending="true"/>`;
  assert.deepEqual(await linkedRows('none', names + partsOf('x_num', ordered)), [
    { name: 'I1', v: 0 },
    { name: 'I2', v: 0 },
    { name: 'I3', v: 0 },
  ]);
});

test('a hidden number of the parent sums to 0 in a link-entity, and a field share counts in its row', async () => {
  const toParent = `<link-entity name="x_item" from="x_itemid" to="x_item" alias="i">${total('x_num')}</link-entity>`;
  assert.deepEqual(await fetched('none', aggregate('x_partid', 'count') + toParent), [{ n: 5, v: 0 }]);
  assert.deepEqual(await linkedRows('shared', partsOf('x_num', total)), [{ v: 30 }]);
});

test('a count of a money column of a link-entity is refused for every caller', async () => {
  for (const who of BOTH)
    for (const inner of [counts, everything]) await refused(who, itemsWith(partsOf('x_mon', inner)), MONEY_COUNT);
});

test('an aggregate over no row is 0 for a whole number and absent for the other types', async () => {
  const none = '<filter><condition attribute="x_name" operator="eq" value="none"/></filter>';
  for (const who of BOTH) {
    assert.deepEqual(await fetched(who, everything('x_num') + none), [zero(0)], who);
    assert.deepEqual(await fetched(who, everything('x_dec') + none), [{ c: 0, cc: 0, cd: 0 }], who);
    assert.deepEqual(await fetched(who, amounts('x_mon') + none), [{}], who);
  }
});

test('an aggregate through a lookup is refused for every caller when the table has no column of that name', async () => {
  for (const who of [...BOTH, 'shared'])
    for (const method of ['sum', 'max'])
      await refused(who, apply(`aggregate(x_item/x_only with ${method} as n)`), [
        400,
        '0x80041103',
        "'x_part' entity doesn't contain attribute with Name = 'x_only' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).",
      ]);
  assert.deepEqual(await applied('none', 'groupby((x_item/x_only),aggregate($count as n))'), [{ n: 5 }]);
});

// @test-kind security: a hidden whole number of a link-entity is answered as 0, an amount without a value, and an extreme of a text and an $orderby beside a group of a lookup have the refusal of every caller (recorded 2026-12-24, two runs with different hidden values); the sum of a text and an $orderby beside an aggregate through a lookup have no recording there and stay refused
test('the other aggregates of a hidden column of a lookup stay refused', async () => {
  const linked = (name, method) =>
    fetch(`<link-entity name="x_item" from="x_itemid" to="x_item" alias="i">${aggregate(name, method)}</link-entity>`);
  assert.deepEqual(plain((await read('none', linked('x_num', 'max'))).value), [{ n: 0 }]);
  assert.deepEqual(plain((await read('none', itemsWith(partsOf('x_mon', amounts)))).value), [{}]);
  await refused('none', linked('x_secret', 'max'), TEXT_EXTREME);
  await refused('none', `${apply('groupby((x_item/x_only))')}&$orderby=${q('x_item/x_only')}`, [
    400,
    '0x80041134',
    'An alias is required for an order clause for an aggregate Query.',
  ]);
  for (const route of [
    linked('x_secret', 'sum'),
    linked('x_secret', 'avg'),
    `${apply('aggregate(x_item/x_only with max as n)')}&$orderby=n`,
    `${apply('groupby((x_item/x_code),aggregate(x_item/x_only with max as n))')}&$orderby=${q('x_item/x_code')}`,
  ]) {
    const { status, body } = await organization.call('none', 'GET', route);
    assert.deepEqual([status, body.error.code], [403, '0x8004f508'], route);
  }
});

// @test-kind security: the base amount of a hidden money column would tell its value; it is hidden with it (recorded 2026-12-23, two runs: null in $select, no sum)
test('the base amount of a hidden money column is hidden on every read and query path', async () => {
  const amounts = ['60', '20', '14', '18', '106'];
  const paths = [
    'x_parts?$select=x_name,x_mon,x_mon_base',
    'x_parts',
    `x_parts(${id(300)})`,
    `x_items?$select=x_name&$expand=${q('x_parts($select=x_name,x_mon_base;$orderby=x_mon_base)')}`,
    `x_parts?fetchXml=${q('<fetch><entity name="x_part"><attribute name="x_name"/><attribute name="x_mon_base"/><attribute name="x_mon_base" alias="other"/></entity></fetch>')}`,
    `x_items?fetchXml=${q('<fetch><entity name="x_item"><attribute name="x_name"/><link-entity name="x_part" from="x_item" to="x_itemid" alias="p"><attribute name="x_mon_base"/></link-entity></entity></fetch>')}`,
  ];
  const shown = (value) => {
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([name, item]) =>
      /mon|other/.test(name) && item !== null ? [String(item)] : shown(item),
    );
  };
  for (const path of paths) {
    assert.deepEqual(shown(await read('none', path)), [], path);
    assert.ok(shown(await read('admin', path)).includes('60'), path);
  }
  assert.equal((await organization.call('none', 'GET', `x_parts(${id(300)})/x_mon_base`)).status, 204);
  for (const amount of amounts) assert.equal(await where('none', 'x_parts', `x_mon_base eq ${amount}`), '', amount);
  assert.equal(await where('none', 'x_parts', 'x_mon_base ne null'), '');
  const linked = `<link-entity name="x_part" from="x_item" to="x_itemid" alias="p">${aggregate('x_mon_base', 'max')}</link-entity>`;
  const answer = await organization.call(
    'none',
    'GET',
    `x_items?fetchXml=${q(`<fetch aggregate="true"><entity name="x_item">${linked}</entity></fetch>`)}`,
  );
  assert.deepEqual([answer.status, answer.body.error.code], [403, '0x8004f508']);
});

// @test-kind security: a page link names no value of a column hidden from the caller, the base amount of a hidden money column included
test('the next link of a page ordered by a hidden base amount carries none of its values', async () => {
  const { transport, tokens } = organization;
  const response = await globalThis.fetch(
    `${transport.origin}/api/data/v9.2/x_parts?$select=x_name&$orderby=${q('x_mon_base desc')}`,
    { headers: { authorization: `Bearer ${tokens.none}`, prefer: 'odata.maxpagesize=2' } },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(namesOf(body.value), 'K1,K2');
  const link = decodeURIComponent(decodeURIComponent(body['@odata.nextLink']));
  assert.doesNotMatch(link.slice(link.indexOf('$skiptoken')), /x_mon/);
});

// @test-kind security: a field share of a column with a masking rule shows its row under the mask, in a group as well (recorded 2026-12-24, two runs)
test('a field share of a column with a masking rule groups its row under the mask', async () => {
  const { store } = organization;
  await store.transact(() => {
    (store.state.tables.maskingrule ??= []).push({
      maskingruleid: id(600),
      regularexpression: '.',
      maskedcharacter: '*',
    });
    (store.state.tables.attributemaskingrule ??= []).push({
      attributemaskingruleid: id(601),
      entityname: 'x_part',
      attributelogicalname: 'x_secret',
      maskingruleid: { id: id(600) },
    });
  });
  for (const route of [
    apply('groupby((x_secret))'),
    fetch(
      '<attribute name="x_secret" alias="g" groupby="true"/><attribute name="x_partid" alias="n" aggregate="count"/>',
    ),
  ]) {
    const { status, text, body } = await organization.call('shared', 'GET', route);
    assert.equal(status, 200, text);
    assert.doesNotMatch(text, /Gamma/);
    assert.deepEqual(
      plain(body.value).map((row) => row.x_secret ?? row.g ?? null),
      [null, '*****'],
    );
  }
});
