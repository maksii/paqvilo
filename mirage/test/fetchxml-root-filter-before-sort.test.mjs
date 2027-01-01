// @test-kind contract: a FetchXML read that orders its root rows by primary key tests the conditions that read one stored row before that sort; the rows, their order, the error of a failing condition and the counts of a join inside a filter stay those of testing the rows in key order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const id = (group, n) => `${String(group).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const exact = (value) => ({ $type: 'DataverseNumeric', numericType: 'Decimal', value });
const text = { dataverseType: 'nvarchar' };
const owner = (n) => (n ? { id: id(2, n), logical_name: 'owner' } : null);
const NAMES = ['GA', 'ga', null, 'Alpha', 'alpha ', 'Zed', '', 'beta'];
const COUNT = 24;
// Stored out of key order: row `index` holds key (index * 7) % 24 + 1.
const keyAt = (index) => ((index * 7) % COUNT) + 1;
const THINGS = Array.from({ length: COUNT }, (_, index) => ({
  thingid: id(1, keyAt(index)),
  name: NAMES[index % NAMES.length],
  qty: index % 4,
  price: index % 3 === 0 ? 1.5 : index % 3,
  owner: owner(index % 5 === 4 ? 0 : (index % 3) + 1),
}));

function state({ things = THINGS, settings = {} } = {}) {
  return {
    mappings: {
      thing: {
        entitySet: 'things',
        idColumn: 'thingid',
        nameColumn: 'name',
        fields: {
          name: text,
          qty: { dataverseType: 'int' },
          price: { dataverseType: 'decimal' },
          owner: { dataverseType: 'lookup', targets: ['owner'] },
        },
        relationships: { owner: { entity: 'owner', from: 'owner', to: 'ownerid', many: false } },
      },
      owner: {
        entitySet: 'owners',
        idColumn: 'ownerid',
        nameColumn: 'name',
        fields: { name: text },
        relationships: { owner_things: { entity: 'thing', from: 'ownerid', to: 'owner', many: true } },
      },
    },
    tables: {
      thing: things.map((row) => ({ ...row })),
      owner: [1, 2, 3].map((n) => ({ ownerid: id(2, n), name: `Owner ${n}` })),
    },
    settings: { permissionMode: 'permissive', ...settings },
  };
}
const store = (options) => new DataStore({ state: state(options), clock: fixedClock(NOW) }).init();
const fetch = (attributes, body) => `<fetch ${attributes}><entity name="thing">${body}</entity></fetch>`;
const inKeyOrder = (rows) => [...rows].sort((a, b) => (a.thingid < b.thingid ? -1 : 1));
const keys = (rows) => rows.map((row) => row.thingid);
const refusal = (run) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
};
const LINK = '<link-entity name="owner" from="ownerid" to="owner" alias="o" link-type="outer"/>';

// Each filter with the rows it keeps. The last three ask more than the stored row (a lookup's name, the rows without a
// value of a negated text operator, a join): they are tested in key order, as before.
const FILTERS = [
  ['<condition attribute="qty" operator="gt" value="1"/>', (row) => row.qty > 1],
  ['<condition attribute="price" operator="eq" value="1.50"/>', (row) => row.price === 1.5],
  ['<condition attribute="name" operator="like" value="%a%"/>', (row) => /a/i.test(row.name ?? '')],
  ['<condition attribute="name" operator="null"/>', (row) => row.name == null || row.name === ''],
  [
    '<filter type="or"><condition attribute="qty" operator="eq" value="0"/><condition attribute="price" operator="between"><value>2</value><value>3</value></condition></filter>',
    (row) => row.qty === 0 || row.price === 2,
  ],
  [`<condition attribute="owner" operator="eq" value="${id(2, 2)}"/>`, (row) => row.owner?.id === id(2, 2)],
  ['<condition attribute="qty" operator="lt" valueof="price"/>', (row) => row.qty < row.price],
  ['<condition attribute="ownername" operator="eq" value="owner 3"/>', (row) => row.owner?.id === id(2, 3)],
  ['<condition attribute="name" operator="ne" value="ga"/>', (row) => !['GA', 'ga', ''].includes(row.name)],
  [
    '<link-entity name="owner" from="ownerid" to="owner" link-type="any"><filter><condition attribute="name" operator="like" value="%1"/></filter></link-entity>',
    (row) => row.owner?.id === id(2, 1),
  ],
];

for (const [filter, keeps] of FILTERS) {
  test(`the rows of a filter come in key order: ${filter.slice(0, 60)}`, async () => {
    const s = await store();
    const expected = keys(inKeyOrder(THINGS.filter(keeps)));
    const body = `<attribute name="thingid"/><attribute name="qty"/><filter>${filter}</filter>`;
    // A distinct read, a joined read and their first rows order the root rows by key.
    assert.deepEqual(keys(s.fetchXml(fetch('distinct="true"', body)).entities), expected);
    assert.deepEqual(keys(s.fetchXml(fetch('', body + LINK)).entities), expected);
    assert.deepEqual(keys(s.fetchXml(fetch('top="3"', body + LINK)).entities), expected.slice(0, 3));
    assert.deepEqual(
      keys(s.fetchXml(fetch('distinct="true" count="4" page="2"', body)).entities),
      expected.slice(4, 8),
    );
    const counted = s.fetchXml(
      fetch(
        'aggregate="true"',
        `<attribute name="thingid" alias="n" aggregate="count"/><attribute name="qty" alias="most" aggregate="max"/><filter>${filter}</filter>`,
      ),
    ).entities;
    assert.equal(counted[0].n, expected.length);
    // A read of the table alone has no such sort: its rows come as stored.
    assert.deepEqual(keys(s.fetchXml(fetch('', body)).entities).sort(), [...expected].sort());
  });
}

test('rows with the same key keep their stored order behind a filter', async () => {
  const same = ['first', 'second', 'third', 'fourth'].map((name, index) => ({
    thingid: 'not-a-guid',
    name,
    qty: index,
    price: 1,
    owner: owner(1),
  }));
  const s = await store({ things: [...THINGS.slice(0, 3), ...same, ...THINGS.slice(3)] });
  const body =
    '<attribute name="name"/><filter><condition attribute="qty" operator="in"><value>0</value><value>2</value><value>3</value></condition></filter>';
  const rows = s.fetchXml(fetch('', body + LINK)).entities.filter((row) => row.thingid === 'not-a-guid');
  assert.deepEqual(
    rows.map((row) => row.name),
    ['first', 'third', 'fourth'],
  );
});

test('a condition that fails on a stored value fails for the first such row in key order', async () => {
  // Stored first, of a later key: a number beyond the exact range. Stored later, of an earlier key: digits beyond it.
  const things = THINGS.map((row) => ({ ...row }));
  const [exponent, digits] = [things[1], things[7]];
  exponent.price = 1e200;
  digits.price = exact('1'.repeat(170));
  assert.ok(digits.thingid < exponent.thingid);
  const s = await store({ things });
  const filter = '<filter><condition attribute="price" operator="gt" value="1"/></filter>';
  const failure = (attributes, body) => {
    const error = refusal(() => s.fetchXml(fetch(attributes, body + filter)));
    return error && { code: error.code, message: error.message };
  };
  const ofDigits = {
    code: 'NumericPrecisionUnsupported',
    message: 'Numeric literal exceeds the bounded 160-character precision representation.',
  };
  const ofExponent = {
    code: 'NumericPrecisionUnsupported',
    message: 'Numeric exponent exceeds the bounded precision representation.',
  };
  assert.deepEqual(failure('aggregate="true"', '<attribute name="thingid" alias="n" aggregate="count"/>'), ofDigits);
  assert.deepEqual(failure('distinct="true"', '<attribute name="thingid"/>'), ofDigits);
  assert.deepEqual(failure('', `<attribute name="thingid"/>${LINK}`), ofDigits);
  // A read of the table alone tests its rows as stored.
  assert.deepEqual(failure('', '<attribute name="thingid"/>'), ofExponent);
  // A filter that leaves the failing rows to another condition fails nowhere.
  const guarded =
    '<attribute name="thingid"/><filter><condition attribute="qty" operator="eq" value="0"/><condition attribute="price" operator="gt" value="0"/></filter>';
  assert.ok(exponent.qty !== 0 && digits.qty !== 0);
  assert.equal(
    s.fetchXml(fetch('distinct="true"', guarded)).entities.length,
    things.filter((row) => row.qty === 0).length,
  );
});

test('a join inside a filter counts its rows towards the join limit in key order', async () => {
  // Key 1 and key 7 share owner 2, keys 2 to 6 share owner 1, key 8 has owner 3; keys 2 and 3 are stored first.
  const ownerOf = { 1: 2, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 2, 8: 3 };
  const things = [2, 3, 1, 4, 5, 6, 7, 8].map((key) => ({
    thingid: id(1, key),
    name: `T${key}`,
    qty: key,
    price: 1,
    owner: owner(ownerOf[key]),
  }));
  const limit = 6;
  // Each root row joins the rows of its owner; the read stops at the first sum over the limit.
  const stopsAt = (rows) => {
    let joined = 0;
    for (const row of rows) {
      joined += things.filter((other) => other.owner.id === row.owner.id).length;
      if (joined > limit) return joined;
    }
    return null;
  };
  assert.deepEqual([stopsAt(inKeyOrder(things)), stopsAt(things)], [7, 10]);
  const s = await store({ things, settings: { fetchJoinRowLimit: limit } });
  const body =
    '<attribute name="thingid"/><filter><link-entity name="owner" from="ownerid" to="owner" link-type="any"><link-entity name="thing" from="owner" to="ownerid" link-type="inner"/></link-entity></filter>';
  for (const attributes of ['distinct="true"', 'distinct="true" count="2" page="1"']) {
    const error = refusal(() => s.fetchXml(fetch(attributes, body)));
    assert.equal(error?.code, 'UnsupportedQuery');
    assert.equal(error.details.joinRows, 7);
    assert.match(error.message, /with 7 of 7 joined rows/);
  }
});
