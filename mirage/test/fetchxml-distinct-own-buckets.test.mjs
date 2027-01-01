// @test-kind contract: a distinct FetchXML read whose rows each hold a root GUID key of their own skips the equality buckets and projects only its page; it answers as the bucket pass does, rows that share a bucket still merge, and a value the bucket pass refuses still fails the read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { equalityKey } from '../lib/dataverse-values.mjs';
import { canFormEqualityKey } from '../lib/fetchxml-engine.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const id = (group, n) => `${String(group).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const exact = (value) => ({ $type: 'DataverseNumeric', numericType: 'Decimal', value });
const text = { dataverseType: 'nvarchar' };
const NAMES = ['GA', 'ga', 'gá', 'Alpha', 'alpha ', 'Zed', null, 'beta'];

function state({ things = 24, extra = [] } = {}) {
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
          big: { dataverseType: 'float' },
          owner: { dataverseType: 'lookup', targets: ['owner'] },
        },
        relationships: {
          owner: { entity: 'owner', from: 'owner', to: 'ownerid', many: false },
          thing_parts: { entity: 'part', from: 'thingid', to: 'thing', many: true },
        },
      },
      owner: { entitySet: 'owners', idColumn: 'ownerid', nameColumn: 'name', fields: { name: text } },
      part: {
        entitySet: 'parts',
        idColumn: 'partid',
        nameColumn: 'name',
        fields: { name: text, size: { dataverseType: 'int' }, thing: { dataverseType: 'lookup', targets: ['thing'] } },
      },
    },
    tables: {
      // Stored out of key order, so that the order of the answer is the engine's and not the table's.
      thing: [
        ...Array.from({ length: things }, (_, index) => ({
          thingid: id(1, ((index * 7) % things) + 1),
          name: NAMES[index % NAMES.length],
          qty: index % 4,
          price: index % 3 === 0 ? 1.5 : index % 3,
          big: index,
          owner: index % 5 === 4 ? null : { id: id(2, (index % 3) + 1), logical_name: 'owner' },
        })),
        ...extra,
      ],
      owner: [1, 2, 3].map((n) => ({ ownerid: id(2, n), name: `Owner ${n}` })),
      part: Array.from({ length: 30 }, (_, index) => ({
        partid: id(3, index + 1),
        name: `P${index % 2}`,
        size: index % 2,
        thing: { id: id(1, (index % 10) + 1), logical_name: 'thing' },
      })),
    },
    settings: { permissionMode: 'permissive' },
  };
}
const store = (options) => new DataStore({ state: state(options), clock: fixedClock(NOW) }).init();
const fetch = (attributes, body) => `<fetch ${attributes}><entity name="thing">${body}</entity></fetch>`;
const shown = (result) => ({
  entities: result.entities,
  more_records: result.more_records,
  paging_cookie: result.paging_cookie,
  total_record_count: result.total_record_count,
});
const keysOf = (result) => result.entities.map((row) => row.thingid).sort();
const escapeAttribute = (value) =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const refusal = (run) => {
  try {
    run();
  } catch (error) {
    return { code: error.code, message: error.message };
  }
  return null;
};

const KEYED = '<attribute name="thingid"/><attribute name="name"/><attribute name="qty"/><attribute name="price"/>';
const OWNER =
  '<link-entity name="owner" from="ownerid" to="owner" alias="o" link-type="outer"><attribute name="name"/></link-entity>';
const BODIES = {
  'no order': KEYED,
  'text order': `${KEYED}<order attribute="name"/>`,
  'two orders': `${KEYED}<order attribute="qty" descending="true"/><order attribute="name"/>`,
  'order by an unselected column': `${KEYED}<order attribute="big" descending="true"/>`,
  'a to-one link': `${KEYED}<order attribute="name"/>${OWNER}`,
  'a filter': `${KEYED}<order attribute="price"/><filter><condition attribute="qty" operator="gt" value="0"/></filter>`,
};

for (const [name, body] of Object.entries(BODIES)) {
  test(`rows with a key of their own answer as the read without distinct: ${name}`, async () => {
    const s = await store();
    for (const paging of ['', 'top="5"', 'count="5" page="1" returntotalrecordcount="true"', 'count="7" page="3"']) {
      const distinct = s.fetchXml(fetch(`distinct="true" ${paging}`, body));
      assert.deepEqual(shown(distinct), shown(s.fetchXml(fetch(paging, body))), paging);
      // Through the Dataverse Web API the selected columns settle the ties of a distinct read: the same rows, in its order.
      const direct = s.fetchXml(fetch(`distinct="true" ${paging}`, body), { admin: true }, { dataverseWebApi: true });
      assert.equal(direct.entities.length, distinct.entities.length, paging);
      if (!paging) assert.deepEqual(keysOf(direct), keysOf(distinct));
    }
  });
}

test('the pages of a distinct read follow its cookies to the rows of the whole read', async () => {
  const s = await store();
  const body = `${KEYED}<order attribute="name"/><order attribute="qty"/>`;
  const whole = s.fetchXml(fetch('distinct="true"', body)).entities;
  assert.equal(whole.length, 24);
  const pages = [];
  let cookie = '';
  for (let page = 1; page <= 6; page++) {
    const result = s.fetchXml(fetch(`distinct="true" count="5" page="${page}"${cookie}`, body));
    pages.push(...result.entities);
    assert.equal(result.more_records, page < 5);
    if (!result.more_records) break;
    cookie = ` paging-cookie="${escapeAttribute(result.paging_cookie)}"`;
  }
  assert.deepEqual(pages, whole);
});

test('rows that share a bucket merge: joined rows, a key written twice, and reads without the key', async () => {
  const twice = { thingid: id(1, 3).toUpperCase(), name: 'Twice', qty: 9, price: 9, big: 9, owner: null };
  const s = await store({ extra: [twice, { ...twice }] });
  // Each of ten things has three parts: the join repeats the thing, and the distinct read shows it once.
  const joined = `${KEYED}<order attribute="thingid"/><link-entity name="part" from="thing" to="thingid" alias="p"/>`;
  assert.equal(s.fetchXml(fetch('', joined)).entities.length, 36);
  const once = s.fetchXml(fetch('distinct="true"', joined)).entities;
  assert.equal(once.length, 11);
  assert.equal(new Set(once.map((row) => `${row.thingid.toLowerCase()} ${row.name}`)).size, 11);
  // Two stored rows with one key and equal values are one row; the stored row of another spelling stays its own.
  const named = s.fetchXml(
    fetch(
      'distinct="true"',
      `${KEYED}<filter><condition attribute="thingid" operator="eq" value="${id(1, 3)}"/></filter>`,
    ),
  ).entities;
  assert.deepEqual(
    named.map((row) => [row.thingid, row.qty]),
    [
      [id(1, 3), 2],
      [id(1, 3).toUpperCase(), 9],
    ],
  );
  // Without the key the names are the buckets, under the collation: GA, ga and gá are one, shown as stored first.
  const names = s.fetchXml(fetch('distinct="true"', '<attribute name="name"/>')).entities;
  assert.deepEqual(names.map((row) => row.name ?? null).sort(), ['Alpha', 'GA', 'Twice', 'Zed', 'beta', null]);
  // An aliased key is still the key of the row: the three rows that hold one GUID are one row.
  const aliased = s.fetchXml(fetch('distinct="true"', '<attribute name="thingid" alias="key"/>')).entities;
  assert.equal(aliased.length, 24);
});

test('text keys that the collation holds equal are one bucket', async () => {
  const rows = ['A', 'a', 'B'].map((key) => ({ thingid: key, name: 'same', qty: 1, price: 1, big: 1, owner: null }));
  const s = await new DataStore({
    state: { ...state({ things: 0 }), tables: { ...state({ things: 0 }).tables, thing: rows } },
    clock: fixedClock(NOW),
  }).init();
  const result = s.fetchXml(fetch('distinct="true"', '<attribute name="thingid"/><attribute name="name"/>'));
  assert.deepEqual(
    result.entities.map((row) => row.thingid),
    ['A', 'B'],
  );
});

// @test-kind compatibility: a float column holds at most -100000000000 to 100000000000 (Microsoft Learn .NET API reference, Microsoft.Xrm.Sdk.Metadata.DoubleAttributeMetadata.MinSupportedValue and MaxSupportedValue), so a write refuses the float that a distinct read cannot key, and the distinct read of what a write stores answers as the plain read
test('a write refuses the float that a distinct read cannot key: it is outside the range of the type', async () => {
  const s = await store();
  const row = (n, big) => ({ thingid: id(1, n), name: 'Written', qty: 1, price: 1, big, owner: null });
  for (const big of [1e200, -1e200, 100000000001])
    assert.throws(
      () => s.createRecord('thing', row(90, big), { admin: true }, { coerce: true }),
      (error) => error.code === 'DecimalValueOutOfRange' && error.details.innerCode === '0x80044330',
      String(big),
    );
  // The largest float that a column holds is written, and the distinct read answers as the read without distinct.
  assert.equal(s.createRecord('thing', row(90, 100000000000), { admin: true }, { coerce: true }).big, 100000000000);
  const selected = '<attribute name="thingid"/><attribute name="big"/><order attribute="big" descending="true"/>';
  const distinct = s.fetchXml(fetch('distinct="true"', selected));
  assert.deepEqual(shown(distinct), shown(s.fetchXml(fetch('', selected))));
  assert.equal(distinct.entities.length, 25);
  assert.deepEqual(distinct.entities[0], { thingid: id(1, 90), big: 100000000000 });
});

// @test-kind contract: a state seeded with a number outside the bounded exact-number representation fails a distinct read with NumericPrecisionUnsupported, as an exact comparison of that number does; no write stores such a float (the test above), so only a seeded state holds one
test('a seeded value whose equality key cannot be formed fails the distinct read, selected or ordered by', async () => {
  // Seeded, not written: a float column holds no 1e200 (float-column-range.test.mjs).
  const outside = { thingid: id(1, 90), name: 'Outside', qty: 1, price: 1, big: 1e200, owner: null };
  const long = { thingid: id(1, 91), name: 'Long', qty: 1, price: exact('1'.repeat(170)), big: 1, owner: null };
  const exponent = {
    code: 'NumericPrecisionUnsupported',
    message: 'Numeric exponent exceeds the bounded precision representation.',
  };
  const s = await store({ extra: [outside] });
  const selected = '<attribute name="thingid"/><attribute name="big"/>';
  assert.equal(s.fetchXml(fetch('', selected)).entities.length, 25);
  assert.deepEqual(
    refusal(() => s.fetchXml(fetch('distinct="true"', selected))),
    exponent,
  );
  const ordered = '<attribute name="thingid"/><order attribute="big"/>';
  assert.deepEqual(
    refusal(() => s.fetchXml(fetch('distinct="true"', ordered))),
    exponent,
  );
  // The row is outside the read: nothing fails.
  const without = `${selected}<filter><condition attribute="name" operator="ne" value="Outside"/></filter>`;
  assert.equal(s.fetchXml(fetch('distinct="true"', without)).entities.length, 24);
  const t = await store({ extra: [long] });
  assert.deepEqual(
    refusal(() => t.fetchXml(fetch('distinct="true"', '<attribute name="thingid"/><attribute name="price"/>'))),
    {
      code: 'NumericPrecisionUnsupported',
      message: 'Numeric literal exceeds the bounded 160-character precision representation.',
    },
  );
});

test('canFormEqualityKey is true only for values whose equality key forms', () => {
  const forms = (value) => refusal(() => equalityKey(value)) === null;
  const below = (value) => {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    view.setBigUint64(0, view.getBigUint64(0) - 1n);
    return view.getFloat64(0);
  };
  const numbers = [
    0,
    -0,
    1,
    -1.5,
    1e21,
    1e-7,
    1e128,
    below(1e129),
    1e129,
    -1e129,
    1e200,
    Number.MAX_VALUE,
    1e-128,
    -1e-128,
    below(1e-128),
    1e-200,
    Number.MIN_VALUE,
    Number.NaN,
    Infinity,
    -Infinity,
  ];
  for (const value of numbers) assert.equal(canFormEqualityKey(value), forms(value), String(value));
  assert.deepEqual([below(1e129), 1e129, 1e-128, below(1e-128)].map(canFormEqualityKey), [true, false, true, false]);
  const others = [
    null,
    undefined,
    '',
    'text',
    true,
    id(1, 1),
    { id: id(1, 1), logical_name: 'thing' },
    { value: 3, label: 'Three' },
    exact('1.50'),
    exact('1'.repeat(160)),
    exact('1'.repeat(161)),
    exact('1e200'),
    exact('1e3'),
    [1, 'a', null],
    [1e200],
    { other: 1 },
    { id: { nested: true } },
    10n,
  ];
  for (const value of others) if (canFormEqualityKey(value)) assert.ok(forms(value), JSON.stringify(String(value)));
  assert.equal(canFormEqualityKey(exact('1.50')), true);
  assert.equal(canFormEqualityKey(exact('1'.repeat(161))), false);
  assert.equal(canFormEqualityKey([1e200]), false);
  assert.equal(canFormEqualityKey({ id: id(1, 1) }), true);
});
