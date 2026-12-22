// @test-kind observation: recorded live 2026-12-22, two equal runs: portal Web API FetchXML from an enabled table through two tables that are not enabled to a third that is, with and without a column of a table that is not enabled
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2200-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TABLES = ['x_order', 'x_batch', 'x_grade', 'x_label'];
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const enabled = (table, fields) => ({ [`Webapi/${table}/enabled`]: 'true', [`Webapi/${table}/fields`]: fields });
const LISTED = { ...enabled('x_order', 'x_code'), ...enabled('x_label', 'x_flag') };
const table = (name, fields, relationships) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_code',
  fields: { x_code: text, createdon: { dataverseType: 'datetime' }, ...fields },
  relationships,
});
const parent = (entity) => ({ entity, from: `${entity}ref`, to: `${entity}id`, many: false });
const state = (readable) => ({
  mappings: {
    x_order: table('x_order', { x_batchref: lookup('x_batch') }, { x_batchref: parent('x_batch') }),
    x_batch: table('x_batch', { x_graderef: lookup('x_grade') }, { x_graderef: parent('x_grade') }),
    x_grade: table('x_grade', {}, {}),
    x_label: table('x_label', { x_flag: text, x_graderef: lookup('x_grade') }, { x_graderef: parent('x_grade') }),
  },
  tables: {
    x_order: [
      { x_orderid: G(1), x_code: 'O1', x_batchref: G(2) },
      { x_orderid: G(5), x_code: 'O2', x_batchref: null },
    ],
    x_batch: [{ x_batchid: G(2), x_code: 'B1', x_graderef: G(3) }],
    x_grade: [{ x_gradeid: G(3), x_code: 'G1' }],
    x_label: [{ x_labelid: G(4), x_code: 'L1', x_flag: 'yes', x_graderef: G(3) }],
  },
  permissions: readable.map((entity) => ({
    id: entity,
    entity,
    scope: 'global',
    roles: ['Member'],
    operations: ['read'],
  })),
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});

async function start(t, { settings = LISTED, readable = TABLES, observed } = {}) {
  const call = await startPortalSite(t, { settings, initial: state(readable), name: 'unenabled-links', observed });
  // The query of the recording; each argument is what a link holds beside its nested link.
  return async ({ root = '', batch = '', grade = '', label = '<attribute name="x_flag"/>', head = '' } = {}) => {
    const xml =
      `<fetch${head}><entity name="x_order">${head ? '' : '<attribute name="x_code"/>'}${root}` +
      `<link-entity name="x_batch" from="x_batchid" to="x_batchref" alias="b">${batch}` +
      `<link-entity name="x_grade" from="x_gradeid" to="x_graderef" alias="g">${grade}` +
      `<link-entity name="x_label" from="x_graderef" to="x_gradeid" alias="l">${label}</link-entity>` +
      '</link-entity></link-entity></entity></fetch>';
    const { status, json } = await call(`/_api/x_orders?fetchXml=${encodeURIComponent(xml)}`);
    return status === 200 ? json.value : [status, json.error.code, json.error.message];
  };
}
const refused = (column, name) => [403, '90040101', `Attribute ${column} in table ${name} is not enabled for Web Api.`];
const condition = (column, value) =>
  `<filter><condition attribute="${column}" operator="eq" value="${value}"/></filter>`;
const names = (rows) => rows.map((row) => [row.x_code, row['l.x_flag'], row['b.x_code']]);

test('links into tables that are not enabled are admitted at any depth while their columns are refused', async (t) => {
  const read = await start(t);
  const row = [['O1', 'yes', undefined]];
  assert.deepEqual(names(await read()), row);
  assert.deepEqual(names(await read({ label: `<attribute name="x_flag"/>${condition('x_flag', 'yes')}` })), row);
  assert.deepEqual(await read({ batch: '<attribute name="x_code"/>' }), refused('x_code', 'x_batch'));
  assert.deepEqual(await read({ batch: condition('x_code', 'B1') }), refused('x_code', 'x_batch'));
  assert.deepEqual(
    await read({ label: '<attribute name="x_flag"/><attribute name="createdon"/>' }),
    refused('createdon', 'x_label'),
  );
});

test('the same queries answer rows once both tables are enabled, except for a column that is not listed', async (t) => {
  const settings = { ...LISTED, ...enabled('x_batch', 'x_code'), ...enabled('x_grade', 'x_code') };
  const read = await start(t, { settings });
  assert.deepEqual(names(await read()), [['O1', 'yes', undefined]]);
  assert.deepEqual(names(await read({ batch: '<attribute name="x_code"/>' })), [['O1', 'yes', 'B1']]);
  assert.deepEqual(names(await read({ batch: condition('x_code', 'B1') })), [['O1', 'yes', undefined]]);
  assert.deepEqual(
    await read({ label: '<attribute name="x_flag"/><attribute name="createdon"/>' }),
    refused('createdon', 'x_label'),
  );
});

// @test-kind unproven: an order, an aggregate, all-attributes, a key and an aliased condition of a table that is not enabled were not recorded; they are refused as a selected column is
test('every other use of a column of a table that is not enabled is refused', async (t) => {
  const read = await start(t);
  for (const [name, query, column] of [
    ['order', { batch: '<order attribute="x_code"/>' }, 'x_code'],
    ['root order', { root: '<order entityname="b" attribute="x_code"/>' }, 'x_code'],
    ['key', { batch: condition('x_batchid', G(2)) }, 'x_batchid'],
    [
      'root condition',
      { root: condition('x_code', 'B1').replace('<condition', '<condition entityname="b"') },
      'x_code',
    ],
    ['all columns', { batch: '<all-attributes/>' }, 'All Columns'],
    [
      'aggregate',
      { head: ' aggregate="true"', batch: '<attribute name="x_code" alias="n" aggregate="count"/>', label: '' },
      'x_code',
    ],
  ])
    assert.deepEqual(await read(query), refused(column, 'x_batch'), name);
  const listed = await start(t, { observed: { webApiFetchJoinFields: 'listed', evidence: 'Invented fixture' } });
  assert.deepEqual((await listed({ batch: '<attribute name="x_code"/>' })).slice(0, 2), [403, '90040101']);
});

// @test-kind security: a join compares two values as a condition does, so a key no relationship uses would tell which values a table that is not enabled holds; not recorded
test('a join on a column no relationship uses is refused on a table that is not enabled', async (t) => {
  const read = await start(t);
  const probe = (from, to) => read({ root: `<link-entity name="x_batch" from="${from}" to="${to}" alias="p"/>` });
  assert.deepEqual(await probe('x_code', 'x_code'), refused('x_code', 'x_batch'));
  assert.deepEqual(names(await probe('x_batchid', 'x_batchref')), [['O1', 'yes', undefined]]);
  const below = await read({ batch: '<link-entity name="x_label" from="x_flag" to="x_code" alias="p"/>' });
  assert.deepEqual(below, refused('x_code', 'x_batch'));
});

// @test-kind security: a link without columns must not read through a table the visitor has no read permission on; the outer link of dec17-portal scope-item-contact-parent-ab-1797636566155 answered 403 90040120
test('every linked table still needs a read permission', async (t) => {
  for (const denied of ['x_batch', 'x_grade', 'x_label']) {
    const read = await start(t, { readable: TABLES.filter((name) => name !== denied) });
    const [status, code, message] = await read();
    assert.deepEqual([status, code], [403, '90040120'], denied);
    assert.match(message, new RegExp(denied));
  }
});
