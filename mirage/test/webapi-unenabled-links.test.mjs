// @test-kind observation: recorded live 2026-12-22, two equal runs: portal Web API FetchXML from an enabled table through two tables that are not enabled to a third that is, with and without a column of a table that is not enabled, and an order, a filter, an aggregate, a grouping, all-attributes and an exists link on one, its key and join column in each of these places, and a condition that names its link
import test, { after, before } from 'node:test';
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
const state = (readable, scopes = {}) => ({
  mappings: {
    x_order: table('x_order', { x_hidden: text, x_batchref: lookup('x_batch') }, { x_batchref: parent('x_batch') }),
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
    scope: scopes[entity] ?? 'global',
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

async function start(t, { settings = LISTED, readable = TABLES, observed, scopes } = {}) {
  const call = await startPortalSite(t, {
    settings,
    initial: state(readable, scopes),
    name: 'unenabled-links',
    observed,
  });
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
// The tests that start no site of their own only read, as one signed-in visitor: they share this site, which is
// started for the file and closed after it.
const closers = [];
let shared;
before(async () => {
  shared = await start({ after: (close) => closers.push(close) });
});
after(async () => {
  for (const close of closers) await close();
});
const refused = (column, name) => [403, '90040101', `Attribute ${column} in table ${name} is not enabled for Web Api.`];
const condition = (column, value) =>
  `<filter><condition attribute="${column}" operator="eq" value="${value}"/></filter>`;
const names = (rows) => rows.map((row) => [row.x_code, row['l.x_flag'], row['b.x_code']]);

test('links into tables that are not enabled are admitted at any depth while their columns are refused', async () => {
  const read = shared;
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

test('every recorded use of a column of a table that is not enabled is refused', async () => {
  const read = shared;
  const grouped = '<attribute name="x_code" alias="n" groupby="true"/>';
  const aggregate = { head: ' aggregate="true"', label: '' };
  for (const [name, query, column] of [
    ['order', { batch: '<order attribute="x_code"/>' }, 'x_code'],
    ['root order', { root: '<order entityname="b" attribute="x_code"/>' }, 'x_code'],
    ['filter', { batch: condition('x_code', 'B1') }, 'x_code'],
    ['all columns', { batch: '<all-attributes/>' }, 'All Columns'],
    ['aggregate', { ...aggregate, batch: '<attribute name="x_code" alias="n" aggregate="count"/>' }, 'x_code'],
    ['groupby', { ...aggregate, batch: grouped }, 'x_code'],
  ])
    assert.deepEqual(await read(query), refused(column, 'x_batch'), name);
  const count = '<attribute name="x_code" alias="n" aggregate="count"/>';
  assert.deepEqual(
    (await read({ ...aggregate, root: count })).map((row) => row.n),
    [1],
    'a count over the enabled table may join it',
  );
  const exists = '<link-entity name="x_batch" from="x_batchid" to="x_batchref" link-type="exists"/>';
  assert.deepEqual(names(await read({ root: exists })), [['O1', 'yes', undefined]]);
});

test('the key and the join column of a table that is not enabled serve only the join', async () => {
  const read = shared;
  const aggregate = { head: ' aggregate="true"', label: '' };
  for (const [name, query, column = 'x_batchid'] of [
    ['key selected', { batch: '<attribute name="x_batchid"/>' }],
    ['key ordered', { batch: '<order attribute="x_batchid"/>' }],
    ['key counted', { ...aggregate, batch: '<attribute name="x_batchid" alias="n" aggregate="count"/>' }],
    ['key filtered', { batch: condition('x_batchid', G(2)) }],
    ['join column filtered', { batch: condition('x_graderef', G(3)) }, 'x_graderef'],
  ])
    assert.deepEqual(await read(query), refused(column, 'x_batch'), name);
});

test('a condition that names the link of a table that is not enabled is refused, also a null test on an outer link', async () => {
  const read = shared;
  const outer = '<link-entity name="x_batch" from="x_batchid" to="x_batchref" link-type="outer" alias="p"/>';
  for (const column of ['x_code', 'x_batchid']) {
    const test = (alias, rest) =>
      `<filter><condition entityname="${alias}" attribute="${column}" operator=${rest}/></filter>`;
    assert.deepEqual(await read({ root: test('b', '"eq" value="B1"') }), refused(column, 'x_batch'), column);
    assert.deepEqual(await read({ root: outer + test('p', '"null"') }), refused(column, 'x_batch'), column);
  }
});

// @test-kind contract: observed.webApiFetchJoinFields: listed checks the join columns before the columns of a link
test('with listed join fields a column of a table that is not enabled stays refused', async (t) => {
  const listed = await start(t, { observed: { webApiFetchJoinFields: 'listed', evidence: 'Invented fixture' } });
  assert.deepEqual((await listed({ batch: '<attribute name="x_code"/>' })).slice(0, 2), [403, '90040101']);
});

// @test-kind security+observation: recorded live 2026-12-22, two equal runs: an outer link from an enabled table may join a table that is not enabled on two text columns, while a column of it stays refused; an inner link on such columns was recorded on 2026-12-24 (webapi-text-joins.test.mjs) with Global Read on every table only, so it stays refused under another scope, and a join on them below such a table was not recorded and stays refused, because they compare the value as a condition does
test('a join on a column no relationship uses is accepted only as recorded', async (t) => {
  const read = shared;
  const scoped = await start(t, { scopes: { x_batch: 'contact' } });
  const probe = (from, to, type = '', inner = '', query = read) =>
    query({ root: `<link-entity name="x_batch" from="${from}" to="${to}" alias="p"${type}>${inner}</link-entity>` });
  const outer = ' link-type="outer"';
  const row = [['O1', 'yes', undefined]];
  assert.deepEqual(names(await probe('x_code', 'x_code', outer)), row);
  for (const inner of ['<attribute name="x_code"/>', condition('x_code', 'B1')])
    assert.deepEqual(await probe('x_code', 'x_code', outer, inner), refused('x_code', 'x_batch'));
  for (const type of ['', ' link-type="inner"', ' link-type="exists"']) {
    assert.deepEqual(await probe('x_code', 'x_code', type), [], `${type}: no batch has the code of an order`);
    const closed = await probe('x_code', 'x_code', type, '', scoped);
    assert.deepEqual(closed, refused('x_code', 'x_batch'), `${type}: a Contact permission`);
    const named = await probe('x_code', 'x_code', type, '<attribute name="x_code"/>');
    assert.deepEqual(named, refused('x_code', 'x_batch'), `${type}: a column`);
  }
  assert.deepEqual(names(await probe('x_batchid', 'x_batchref')), row);
  for (const type of ['', outer]) {
    const below = `<link-entity name="x_label" from="x_flag" to="x_code" alias="p"${type}/>`;
    assert.deepEqual(await read({ batch: below }), refused('x_code', 'x_batch'), type);
  }
  const listed = await start(t, { observed: { webApiFetchJoinFields: 'listed', evidence: 'Invented fixture' } });
  const strict = await listed({
    root: `<link-entity name="x_batch" from="x_code" to="x_code" alias="p"${outer}/>`,
  });
  assert.deepEqual(strict.slice(0, 2), [403, '90040101']);
});

const TEXT_JOIN = '<link-entity name="x_batch" from="x_code" to="x_code" alias="p" link-type="outer">';
const inner = (name, from, columns = '', type = ' link-type="inner"') =>
  `<link-entity name="${name}" from="${from}" to="x_graderef" alias="q"${type}>${columns}</link-entity>`;
/** Two orders, of which only O1 has a batch with its code; reads them with one link in the text join. */
async function matched(t) {
  const initial = state(TABLES);
  initial.tables.x_batch.push({ x_batchid: G(6), x_code: 'O1', x_graderef: G(3) });
  const call = await startPortalSite(t, { settings: LISTED, initial, name: 'unenabled-links' });
  return async (link, columns = '<attribute name="x_code"/>') => {
    const xml = `<fetch><entity name="x_order">${columns}${TEXT_JOIN}${link}</link-entity></entity></fetch>`;
    const { status, json } = await call(`/_api/x_orders?fetchXml=${encodeURIComponent(xml)}`);
    return status === 200
      ? json.value.map((row) => [row.x_code, row['q.x_flag']])
      : [status, json.error.code, json.error.message];
  };
}

test('one inner link in an outer text join drops the parents without a match and returns its listed columns', async (t) => {
  const read = await matched(t);
  const both = ['O1', 'O2'].map((code) => [code, undefined]);
  assert.deepEqual(await read(''), both);
  assert.deepEqual(await read(inner('x_grade', 'x_gradeid')), [['O1', undefined]], 'the inner table is not enabled');
  assert.deepEqual(await read(inner('x_label', 'x_graderef')), [['O1', undefined]]);
  const flag = '<attribute name="x_flag"/>';
  for (const type of [' link-type="inner"', ''])
    assert.deepEqual(await read(inner('x_label', 'x_graderef', flag, type)), [['O1', 'yes']], type);
  const unlisted = inner('x_label', 'x_graderef', '<attribute name="createdon"/>');
  assert.deepEqual(await read(unlisted), refused('createdon', 'x_label'));
  const closed = inner('x_grade', 'x_gradeid', '<attribute name="x_code"/>');
  assert.deepEqual(await read(closed), refused('x_code', 'x_grade'));
  for (const link of ['', inner('x_grade', 'x_gradeid')])
    assert.deepEqual(await read(link, '<attribute name="x_hidden"/>'), refused('x_hidden', 'x_order'), link);
});

// @test-kind security+observation: recorded live 2026-12-22, two equal runs each: an outer link on two text columns is accepted when it is empty or holds one inner link with columns only; with Global Read on every table some more contents were recorded on 2026-12-24 (webapi-text-joins.test.mjs), named here; under another scope of the permission, and for every other content, anything else inside it that drops or empties the rows without a match would tell a visitor whether a value of theirs is stored in a table that is not enabled, and an unlisted root column was recorded as refused
test('an outer join on text columns with anything else in it, below another link or on an unlisted column is refused', async (t) => {
  const open = shared;
  const scoped = await start(t, { scopes: { x_batch: 'contact' } });
  const link = (name, from, to, rest = '', inner = '') =>
    `<link-entity name="${name}" from="${from}" to="${to}"${rest}>${inner}</link-entity>`;
  const outer = ' alias="p" link-type="outer"';
  const guess = (inner, to = 'x_code') => link('x_batch', 'x_code', to, outer, inner);
  const grade = (rest, inner) => link('x_grade', 'x_gradeid', 'x_graderef', rest, inner);
  const label = (rest, inner = '') => link('x_label', 'x_graderef', 'x_graderef', rest, inner);
  const closed = refused('x_code', 'x_batch');
  const filtersInner = '<filter><condition entityname="q" attribute="x_flag" operator="eq" value="yes"/></filter>';
  const comparesInner = '<filter><condition attribute="x_code" operator="eq" valueof="q.x_flag"/></filter>';
  const inFilter = (type) => `<filter>${label(` link-type="${type}"`)}</filter>`;
  // No batch has the code of an order, so an inner link leaves no order; any in a filter of the outer join leaves both.
  const recorded = new Map([
    ...['two inner links', 'a filter in the inner link', 'an order in the inner link', 'a link in a filter'].map(
      (name) => [name, []],
    ),
    ['any', [['O1', 'yes', undefined]]],
  ]);
  const queries = [
    ['two inner links', guess(grade(' alias="q"') + label(' alias="r"'))],
    ['a link in the inner link', guess(grade(' alias="q"', link('x_label', 'x_graderef', 'x_gradeid', ' alias="r"')))],
    ['a filter in the inner link', guess(label(' alias="q"', condition('x_flag', 'yes')))],
    ['an order in the inner link', guess(label(' alias="q"', '<order attribute="x_flag"/>'))],
    ['a root filter on the inner link', guess(label(' alias="q"')) + filtersInner],
    ['a root order on the inner link', guess(label(' alias="q"')) + '<order entityname="q" attribute="x_flag"/>'],
    ['a root valueof on the inner link', guess(label(' alias="q"')) + comparesInner],
    ['an inner link on a text column', guess(link('x_label', 'x_flag', 'x_code', ' alias="q"'))],
    ['an inner link and an unlisted root column', guess(grade(' alias="q"'), 'x_hidden')],
    ['outer', guess(grade(' alias="q" link-type="outer"'))],
    ['exists', guess(grade(' link-type="exists"'))],
    ['in', guess(grade(' link-type="in"'))],
    ['matchfirstrowusingcrossapply', guess(grade(' alias="q" link-type="matchfirstrowusingcrossapply"'))],
    ...['any', 'not any', 'all', 'not all'].map((type) => [type, guess(inFilter(type))]),
    ['a column of an enabled child', guess(label(' alias="q" link-type="outer"', '<attribute name="x_flag"/>'))],
    ['a condition on an enabled child', guess(label(' alias="q" link-type="outer"', condition('x_flag', 'yes')))],
    [
      'two levels',
      guess(grade(' alias="q" link-type="outer"', link('x_label', 'x_graderef', 'x_gradeid', ' alias="r"'))),
    ],
    ['a condition', guess(condition('x_batchid', G(2)))],
    ['an order', guess('<order attribute="x_batchid"/>')],
    ['a column', guess('<attribute name="x_code"/>')],
    ['a link in a filter', `<filter>${link('x_batch', 'x_code', 'x_code', ' link-type="any"')}</filter>`],
    ['an unlisted column of the enabled table', guess('', 'x_hidden')],
    ['a key on the enabled side', guess('', 'x_batchref')],
  ];
  for (const [name, root] of queries)
    for (const read of [open, scoped]) {
      const answer = await read({ root });
      if (read === open && recorded.has(name)) {
        assert.deepEqual(names(answer), recorded.get(name), name);
        continue;
      }
      const [status, code, message] = answer;
      assert.deepEqual([status, code], [403, '90040101'], name);
      if (!['a condition', 'an order'].includes(name)) assert.equal(message, closed[2], name);
    }
  const count = '<attribute name="x_code" alias="n" aggregate="count"/>';
  const aggregate = { head: ' aggregate="true"', label: '' };
  const counted = count + guess(grade(' alias="q"'));
  assert.deepEqual((await open({ ...aggregate, root: count + guess('') }))[0]?.n, 1, 'aggregate');
  assert.deepEqual(await scoped({ ...aggregate, root: count + guess('') }), closed, 'aggregate, Contact permission');
  for (const read of [open, scoped])
    assert.deepEqual(await read({ ...aggregate, root: counted }), closed, 'aggregate, inner link');
  assert.deepEqual(names(await open({ root: guess('') })), [['O1', 'yes', undefined]], 'the recorded form');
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
