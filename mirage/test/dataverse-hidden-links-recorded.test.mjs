// @test-kind observation: the expected values are the answers of the Dataverse Web API to a caller without read on the columns and to an administrator, recorded 2026-12-24, two runs with different hidden values
// Whole number, decimal, money and text columns hidden by column security, read through a link-entity in both directions and
// through a lookup. Two organizations hold the same rows with different hidden values. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `99999999-9999-4999-8999-000000000${n}`;
const TYPES = { whole: 'int', dec: 'decimal', money: 'money', text: 'nvarchar' };
const NUMBERS = ['whole', 'dec', 'money'];
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });
const table = (logicalName, entitySet, letter, fields, relationships) => ({
  logicalName,
  entitySet,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    ...Object.fromEntries(Object.entries(TYPES).map(([name, type]) => [`x_${letter}${name}`, secured(type)])),
    ...fields,
  },
  relationships,
});
const mappings = {
  x_box: table('x_box', 'x_boxes', 'p', {}, {}),
  x_part: table(
    'x_part',
    'x_parts',
    'c',
    { x_box: { dataverseType: 'lookup', targets: ['x_box'] } },
    { x_box: { entity: 'x_box', from: 'x_box', to: 'x_boxid', many: false } },
  ),
};
const valuesOf = (letter, whole) => ({
  [`x_${letter}whole`]: whole,
  [`x_${letter}dec`]: whole && whole + 0.25,
  [`x_${letter}money`]: whole && whole + 0.5,
  [`x_${letter}text`]: whole && `Hidden-${whole}`,
});
// The same rows with two sets of hidden values: another order, other sums, and empty values in other rows.
const SETS = {
  first: { boxes: [4127, 2203, null], parts: [15083, 31469, 48611, 85247, 66103, null] },
  second: { boxes: [1709, 8831, 5519], parts: [72911, null, 20507, 9241, 37813, 54323] },
};
const PARENTS = [100, 100, 101, 102, null, 101];
// The version is stored: without one, Mirage makes the ETag of a row from its content.
const rowsOf = ({ boxes, parts }) => ({
  x_box: boxes.map((whole, index) => ({
    x_boxid: id(100 + index),
    versionnumber: 1000 + index,
    x_name: `Q${index + 1}`,
    ...valuesOf('p', whole),
  })),
  x_part: parts.map((whole, index) => ({
    x_partid: id(200 + index),
    versionnumber: 2000 + index,
    x_name: `K${index + 1}`,
    x_box: PARENTS[index] && { id: id(PARENTS[index]), logical_name: 'x_box' },
    ...valuesOf('c', whole),
  })),
});

const organizations = {};
before(async () => {
  for (const [name, values] of Object.entries(SETS)) {
    const organization = await startSecuredOrganization({
      envPrefix: `PAQ_HIDDEN_LINKS_${name.toUpperCase()}`,
      mappings,
      apps: {
        admin: APPS.admin,
        reader: { appId: '99999999-9999-4999-8999-999999999990', role: 'System Customizer' },
      },
    });
    organizations[name] = organization;
    await organization.store.transact(() => {
      Object.assign(organization.store.state.tables, structuredClone(rowsOf(values)));
    });
  }
});
after(() => Promise.all(Object.values(organizations).map((organization) => organization.close())));

const q = encodeURIComponent;
const BOTH = ['reader', 'admin'];
const plain = (rows) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.includes('@'))));
async function answer(who, route, set = 'first') {
  const { status, body } = await organizations[set].call(who, 'GET', route);
  assert.equal(status, 200, `${who} ${route}: ${JSON.stringify(body)}`);
  return body.value;
}
const rows = async (who, route) => plain(await answer(who, route));
async function refused(route, expected) {
  for (const who of BOTH) {
    const { status, body } = await organizations.first.call(who, 'GET', route);
    assert.deepEqual([status, body?.error?.code, body?.error?.message], expected, `${who} ${route}`);
  }
}

// Child to parent (a) and parent to child (b): the root, its link and the letter of the hidden columns.
const DIRECTIONS = {
  a: { root: 'x_part', set: 'x_parts', link: 'name="x_box" from="x_boxid" to="x_box"', letter: 'p', joined: 5 },
  b: { root: 'x_box', set: 'x_boxes', link: 'name="x_part" from="x_box" to="x_boxid"', letter: 'c', joined: 5 },
};
const condition = (name, operator, value) =>
  `<filter><condition attribute="${name}" operator="${operator}" value="${value}"/></filter>`;
const linked = ({ root, set, link }, inner, { own = '', type = 'inner', filter = '' } = {}) =>
  `${set}?fetchXml=${q(
    `<fetch aggregate="true"><entity name="${root}">${own}${filter}<link-entity ${link} alias="l" link-type="${type}">${inner}</link-entity></entity></fetch>`,
  )}`;
const aggregate = (name, method, alias = 'v') => `<attribute name="${name}" alias="${alias}" aggregate="${method}"/>`;
const group = (name, alias = 'g') => `<attribute name="${name}" alias="${alias}" groupby="true"/>`;
const countOf = ({ root }) => aggregate(`${root}id`, 'count', 'n');
const EXTREMES = ['min', 'max'];
const AMOUNTS = [...EXTREMES, 'sum', 'avg'];
// What the caller reads for a hidden column: 0 for a whole number, nothing for a decimal or money.
const hidden = (type) => (type === 'whole' ? { v: 0 } : {});
const apply = (steps) => `x_parts?$apply=${q(steps)}`;
const TEXT_EXTREME = [400, '0x8004112f', 'Aggregate MAX or MIN is not supported for attribute of type nvarchar.'];
const ROWS = [
  ['no row', (name) => condition(name, 'eq', 'none')],
  ['one row', (name) => condition(name, 'like', '%1')],
  ['every row', () => ''],
];

test('an amount of a hidden column of a link-entity is 0 for a whole number and absent for a decimal and money', async () => {
  for (const direction of Object.values(DIRECTIONS))
    for (const type of NUMBERS)
      for (const method of AMOUNTS)
        for (const join of ['inner', 'outer'])
          for (const [what, filter] of ROWS) {
            const name = `x_${direction.letter}${type}`;
            const route = linked(direction, aggregate(name, method), { type: join, filter: filter('x_name') });
            assert.deepEqual(await rows('reader', route), [hidden(type)], `${name} ${method} ${join} ${what}`);
          }
  const { a, b } = DIRECTIONS;
  for (const [direction, name, values] of [
    [a, 'x_pwhole', [2203, 4127, 12660, 3165]],
    [b, 'x_cwhole', [15083, 85247, 180410, 45102]],
  ])
    for (const [index, method] of AMOUNTS.entries())
      assert.deepEqual(await rows('admin', linked(direction, aggregate(name, method))), [{ v: values[index] }], method);
  const nothing = { filter: condition('x_name', 'eq', 'none') };
  assert.deepEqual(await rows('admin', linked(a, aggregate('x_pwhole', 'max'), nothing)), [{ v: 0 }]);
  assert.deepEqual(await rows('admin', linked(a, aggregate('x_pdec', 'max'), nothing)), [{}]);
});

test('countcolumn of a hidden whole number or text of a link-entity is 0', async () => {
  for (const direction of Object.values(DIRECTIONS))
    for (const type of ['whole', 'text'])
      assert.deepEqual(
        await rows('reader', linked(direction, aggregate(`x_${direction.letter}${type}`, 'countcolumn'))),
        [{ v: 0 }],
        type,
      );
});

test('min and max of a text column of a link-entity are refused for every caller', async () => {
  for (const direction of Object.values(DIRECTIONS))
    for (const method of EXTREMES)
      for (const join of ['inner', 'outer'])
        await refused(linked(direction, aggregate(`x_${direction.letter}text`, method), { type: join }), TEXT_EXTREME);
});

test('a visible count and a visible group beside a hidden amount of a link-entity keep their values', async () => {
  for (const direction of Object.values(DIRECTIONS))
    for (const type of NUMBERS) {
      const amount = aggregate(`x_${direction.letter}${type}`, 'max');
      const own = countOf(direction);
      assert.deepEqual(await rows('reader', linked(direction, amount, { own })), [
        { n: direction.joined, ...hidden(type) },
      ]);
      const boxes = ['Q1', 'Q2', 'Q3'].map((g) => ({ g, ...hidden(type) }));
      const parts = ['K1', 'K2', 'K3', 'K4', 'K6'].map((g) => ({ g, ...hidden(type) }));
      const [ofRoot, ofLink] = direction.root === 'x_box' ? [boxes, parts] : [parts, boxes];
      assert.deepEqual(await rows('reader', linked(direction, amount, { own: group('x_name') })), ofRoot, type);
      assert.deepEqual(await rows('reader', linked(direction, group('x_name') + amount)), ofLink, type);
    }
});

test('a condition on a hidden column of a link-entity counts nothing, for a right value and for a wrong one', async () => {
  const own = countOf(DIRECTIONS.a);
  const asked = (value) =>
    linked(DIRECTIONS.a, aggregate('x_pwhole', 'max') + condition('x_pwhole', 'eq', value), { own });
  for (const value of [4127, 4128]) assert.deepEqual(await rows('reader', asked(value)), [{ n: 0, v: 0 }]);
  assert.deepEqual(await rows('admin', asked(4127)), [{ n: 2, v: 4127 }]);
});

test('a hidden column of a link-entity and of a lookup is one group without its value', async () => {
  for (const [type, value] of Object.entries(valuesOf('p', 2203))) {
    for (const direction of Object.values(DIRECTIONS)) {
      const name = type.replace('x_p', `x_${direction.letter}`);
      assert.deepEqual(await rows('reader', linked(direction, group(name), { own: countOf(direction) })), [{ n: 5 }]);
    }
    const steps = apply(`groupby((x_box/${type}),aggregate($count as n))`);
    assert.deepEqual(await rows('reader', steps), [{ n: 5 }], type);
    assert.deepEqual(
      (await rows('admin', steps)).find((row) => row[`x_box_${type}`] === value),
      { n: 2, [`x_box_${type}`]: value },
    );
  }
});

test('an aggregate through a lookup reads the table itself and is refused for every caller without that column', async () => {
  const missing = (name) => [
    400,
    '0x80041103',
    `'x_part' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
  ];
  for (const type of Object.keys(TYPES))
    for (const method of ['min', 'max', 'sum', 'countdistinct', 'average']) {
      const name = `x_p${type}`;
      const one = `aggregate(x_box/${name} with ${method} as v)`;
      const expected =
        type === 'text' && method === 'average'
          ? [
              400,
              '0x80060888',
              "$apply/aggregate expression 'Microsoft.OData.UriParser.SingleValuePropertyAccessNode' operation does not support value type 'String'.",
            ]
          : missing(name);
      for (const steps of [one, one.replace(')', ',$count as n)'), `groupby((x_name),${one})`])
        await refused(apply(steps), expected);
    }
});

test('$orderby beside a group of a lookup, and through a lookup that is not expanded, is refused for every caller', async () => {
  const alias = [400, '0x80041134', 'An alias is required for an order clause for an aggregate Query.'];
  const link = [400, '0x80041108', 'Link entity with name or alias x_box is not found'];
  for (const type of Object.keys(TYPES)) {
    const path = `x_box/x_p${type}`;
    await refused(`${apply(`groupby((x_name,${path}))`)}&$orderby=x_name`, alias);
    await refused(`${apply(`groupby((${path}))`)}&$orderby=${q(path)}`, alias);
    for (const order of [path, `${path} desc`, `${path},x_name desc`, `x_name desc,${path}`])
      await refused(`x_parts?$select=x_name&$orderby=${q(order)}`, link);
  }
});

const expanded = (order, columns) =>
  `x_parts?$select=x_name&$orderby=${q(order)}&$expand=${q(`x_box($select=${columns})`)}`;
const readParts = async (who, route, column) =>
  (await answer(who, route)).map((row) => [row.x_name, row.x_box?.[column] ?? null]);

test('$orderby through an expanded lookup keeps the order of the rows and hides the value', async () => {
  for (const type of Object.keys(TYPES)) {
    const column = `x_p${type}`;
    for (const direction of ['asc', 'desc'])
      assert.deepEqual(
        await readParts('reader', expanded(`x_box/${column} ${direction}`, column), column),
        ['K1', 'K2', 'K3', 'K4', 'K5', 'K6'].map((name) => [name, null]),
        `${column} ${direction}`,
      );
    assert.deepEqual(
      await readParts('reader', expanded('x_name desc', `x_name,${column}`), column),
      ['K6', 'K5', 'K4', 'K3', 'K2', 'K1'].map((name) => [name, null]),
    );
  }
  assert.deepEqual(await readParts('admin', expanded('x_box/x_pwhole desc', 'x_pwhole'), 'x_pwhole'), [
    ['K1', 4127],
    ['K2', 4127],
    ['K3', 2203],
    ['K6', 2203],
    ['K4', null],
    ['K5', null],
  ]);
});

// Every request above, for each type.
function linkRequests(direction) {
  const own = countOf(direction);
  const requests = [];
  for (const type of Object.keys(TYPES)) {
    const name = `x_${direction.letter}${type}`;
    requests.push(linked(direction, group(name), { own }));
    for (const method of [...AMOUNTS, 'countcolumn'])
      for (const join of ['inner', 'outer']) {
        const amount = aggregate(name, method);
        for (const [, filter] of ROWS)
          requests.push(linked(direction, amount, { type: join, filter: filter('x_name') }));
        requests.push(
          linked(direction, amount, { type: join, own }),
          linked(direction, amount, { type: join, own: group('x_name') }),
          linked(direction, group('x_name') + amount, { type: join }),
        );
        for (const { boxes, parts } of Object.values(SETS)) {
          const [whole] = direction.letter === 'p' ? boxes : parts;
          const value = valuesOf(direction.letter, whole)[name];
          requests.push(linked(direction, amount + condition(name, 'eq', value), { type: join, own }));
        }
      }
  }
  return requests;
}
function lookupRequests() {
  const requests = [];
  for (const type of Object.keys(TYPES)) {
    const column = `x_p${type}`;
    const path = `x_box/${column}`;
    for (const method of ['min', 'max', 'sum', 'average', 'countdistinct'])
      for (const steps of [
        `aggregate(${path} with ${method} as v)`,
        `aggregate(${path} with ${method} as v,$count as n)`,
        `groupby((x_name),aggregate(${path} with ${method} as v))`,
      ])
        requests.push(apply(steps));
    requests.push(
      apply(`groupby((${path}),aggregate($count as n))`),
      `${apply(`groupby((x_name,${path}))`)}&$orderby=x_name`,
      `${apply(`groupby((${path}))`)}&$orderby=${q(path)}`,
      expanded('x_name desc', `x_name,${column}`),
    );
    for (const order of [path, `${path} desc`, `${path},x_name desc`, `x_name desc,${path}`])
      requests.push(`x_parts?$select=x_name&$orderby=${q(order)}`, expanded(order, column));
  }
  return requests;
}

// @test-kind security: two sets of hidden values give a caller without read the same answers in every recorded request, the order of the rows included (Dataverse Web API, recorded 2026-12-24, two runs with different hidden values)
test('no answer through a link or a lookup depends on a hidden value', async () => {
  const requests = [...Object.values(DIRECTIONS).flatMap(linkRequests), ...lookupRequests()];
  const values = Object.values(SETS).flatMap(({ boxes, parts }) => [...boxes, ...parts].filter(Boolean).map(String));
  const text = async (set, who, route) => {
    const { status, text: body } = await organizations[set].call(who, 'GET', route);
    return `${status} ${body.replaceAll(organizations[set].transport.origin, '')}`;
  };
  for (const route of requests) {
    const first = await text('first', 'reader', route);
    assert.equal(first, await text('second', 'reader', route), decodeURIComponent(route));
    const { value } = JSON.parse(first.slice(4));
    if (value)
      for (const hiddenValue of values)
        assert.ok(!JSON.stringify(plain(value)).includes(hiddenValue), decodeURIComponent(route));
  }
  // The same requests tell the two sets apart for a caller who reads the columns.
  for (const route of [
    linked(DIRECTIONS.a, aggregate('x_pwhole', 'sum')),
    linked(DIRECTIONS.b, aggregate('x_cdec', 'max')),
    linked(DIRECTIONS.b, group('x_ctext'), { own: countOf(DIRECTIONS.b) }),
    apply('groupby((x_box/x_pmoney),aggregate($count as n))'),
    expanded('x_box/x_pwhole desc', 'x_pwhole'),
  ]) {
    assert.ok(requests.includes(route), decodeURIComponent(route));
    assert.notEqual(await text('first', 'admin', route), await text('second', 'admin', route));
  }
});
