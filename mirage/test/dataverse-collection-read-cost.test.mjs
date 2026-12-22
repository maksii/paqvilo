// @test-kind contract: a collection read derives the facts of a table once per request, so its time grows with the rows and not with rows times columns
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { createMetadataService } from '../lib/dataverse-metadata.mjs';
import { orderODataProperties } from '../lib/odata-property-order.mjs';
import { fetchXml } from './support/dataverse-query-rules.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000a7';
const PARENT = '20000000-0000-4000-8000-000000000001';
const ROW = (n) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROWS = 40;
let secrets = 0;

// A wide table below a parent table. metadataFields answers per table, as the Solution metadata of a runtime does.
async function wideApi(t, columns = 60) {
  const text = { dataverseType: 'nvarchar' };
  const parentLookup = { dataverseType: 'lookup', targets: ['x_parent'] };
  const wide = { x_name: text, x_parentid: parentLookup };
  for (let index = 0; index < columns; index++) wide[`x_col${index}`] = text;
  const fields = { x_wide: wide, x_parent: { x_name: text } };
  const s = emptyState();
  const mapping = (logicalName, relationships) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'x_name',
    schemaComplete: true,
    fields: fields[logicalName],
    relationships,
  });
  s.mappings.x_wide = mapping('x_wide', {
    x_parentid: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false },
  });
  s.mappings.x_parent = mapping('x_parent', {
    x_parent_wides: { entity: 'x_wide', from: 'x_parentid', to: 'x_parentid', many: true },
  });
  s.tables.x_parent = [{ x_parentid: PARENT, x_name: 'Parent' }];
  s.tables.x_wide = Array.from({ length: ROWS }, (_, n) => ({
    x_wideid: ROW(n),
    x_name: `Row ${n}`,
    x_parentid: PARENT,
  }));
  const calls = { order: [], fields: 0, scans: 0, columns: 0 };
  // Every column the metadata of the wide table is asked for.
  const counted = new Proxy(wide, {
    ownKeys: (target) => {
      const keys = Reflect.ownKeys(target);
      calls.columns += keys.length;
      return keys;
    },
    get: (target, name) => {
      calls.columns++;
      return target[name];
    },
  });
  const signedIn = await signedInDataverse(t, {
    app: APP,
    secret: `PAQ_READ_COST_SECRET_${process.pid}_${++secrets}`,
    state: s,
    settings: { tds: { enabled: false } },
    metadataFields: (logical) => {
      calls.fields++;
      return logical === 'x_wide' ? counted : fields[logical];
    },
  });
  const { metadata, store } = signedIn.api.organization;
  // Every enumeration of the wide table's columns.
  const stored = store.state.mappings.x_wide;
  stored.fields = new Proxy(stored.fields, {
    ownKeys: (target) => {
      calls.scans++;
      return Reflect.ownKeys(target);
    },
  });
  const { httpPropertyOrder } = metadata;
  metadata.httpPropertyOrder = (logical) => {
    calls.order.push(logical);
    return httpPropertyOrder(logical);
  };
  const request = jsonRequests(signedIn);
  const measured = async (path) => {
    Object.assign(calls, { order: [], fields: 0, scans: 0, columns: 0 });
    const answer = await request('GET', path);
    assert.equal(answer.status, 200, answer.text);
    return { rows: answer.json.value, json: answer.json, ...calls };
  };
  return { measured };
}

const linked = (top) =>
  `x_wides?${fetchXml(
    '<attribute name="x_name"/><attribute name="x_parentid"/><link-entity name="x_parent" from="x_parentid" to="x_parentid" alias="p"><attribute name="x_name"/></link-entity>',
    ` top="${top}"`,
    'x_wide',
  )}`;
const READS = {
  'a $select': (top) => `x_wides?$select=x_name&$top=${top}`,
  'every column': (top) => `x_wides?$top=${top}`,
  'an expanded lookup': (top) => `x_wides?$select=x_name&$top=${top}&$expand=x_parentid($select=x_name)`,
  'FetchXML with a link': linked,
};

test('a collection read derives the property order of a table at most once per request', async (t) => {
  const { measured } = await wideApi(t);
  for (const [name, path] of Object.entries(READS)) {
    const { rows, order } = await measured(path(ROWS));
    assert.equal(rows.length, ROWS, name);
    assert.ok(order.includes('x_wide'), name);
    assert.deepEqual(order, [...new Set(order)], name);
  }
  const { json, order } = await measured(`x_parents(${PARENT})?$expand=x_parent_wides($select=x_name)`);
  assert.equal(json.x_parent_wides.length, ROWS);
  assert.deepEqual(order.toSorted(), ['x_parent', 'x_wide']);
});

test('more rows of a collection read look up no more table metadata and enumerate its columns no more often', async (t) => {
  const { measured } = await wideApi(t);
  for (const [name, path] of Object.entries(READS)) {
    await measured(path(2));
    const few = await measured(path(2));
    const many = await measured(path(ROWS));
    assert.equal(few.rows.length, 2, name);
    assert.equal(many.rows.length, ROWS, name);
    assert.equal(many.fields, few.fields, name);
    assert.ok(few.scans > 0, name);
    assert.equal(many.scans, few.scans, name);
  }
});

test('more rows look at no more columns of a table, whether it has 10 or 150', async (t) => {
  for (const columns of [10, 150]) {
    const { measured } = await wideApi(t, columns);
    for (const [name, path] of Object.entries(READS)) {
      await measured(path(2));
      const few = await measured(path(2));
      const many = await measured(path(ROWS));
      assert.ok(few.columns > 0, name);
      assert.equal(many.columns - few.columns, 0, `${name}, ${columns} columns`);
    }
  }
});

test('the columns of a loaded Solution schema are defined once, and again for the object an edit yields', () => {
  let defined = 0;
  const schemaWith = (maxLength) => ({
    tables: {
      x_order: {
        name: 'x_order',
        schemaComplete: true,
        idColumn: 'x_orderid',
        attributes: {
          x_orderid: { name: 'x_orderid', type: 'primarykey' },
          x_name: {
            name: 'x_name',
            type: 'nvarchar',
            maxLength,
            get labels() {
              defined++;
              return {};
            },
          },
        },
      },
    },
    relationships: {},
    targets: {},
    optionSets: {},
  });
  let schema = schemaWith(80);
  const metadata = createMetadataService({ organizationId: PARENT, schema: () => schema });
  const lengthOf = () => metadata.attributes('x_order').find(({ LogicalName }) => LogicalName === 'x_name').MaxLength;
  assert.equal(lengthOf(), 80);
  const once = defined;
  assert.ok(once > 0);
  assert.ok(Object.hasOwn(metadata.recordFields('x_order'), 'x_name'));
  assert.ok(metadata.httpPropertyOrder('x_order').includes('x_name'));
  assert.equal(defined, once);
  schema = schemaWith(120);
  assert.equal(lengthOf(), 120);
});

test('rows that share one property order array have it checked and ranked once', () => {
  let reads = 0;
  const order = new Proxy(['b', 'a'], {
    ownKeys: (target) => {
      reads++;
      return Reflect.ownKeys(target);
    },
  });
  for (let row = 0; row < 5; row++)
    assert.deepEqual(Object.keys(orderODataProperties({ a: row, b: row }, order)), ['b', 'a']);
  assert.equal(reads, 1);
});
