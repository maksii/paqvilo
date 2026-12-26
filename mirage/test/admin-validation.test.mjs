// @test-kind contract: mirage/docs/sim-administration.md: the record, permission, audit and trace routes refuse input the runtime does not know and name its parameter
import test from 'node:test';
import assert from 'node:assert/strict';
import { startAdminHosts } from './support/admin-hosts.mjs';

const ALEX = '11111111-1111-4111-8111-111111111111';
const MISSING = '99999999-9999-4999-8999-999999999999';
const ORDER = '22222222-2222-4222-8222-222222222222';

const described = (table, declared) => ({
  entitySet: `${table}s`,
  idColumn: `${table}id`,
  nameColumn: 'x_name',
  fields: { x_name: { type: 'string' } },
  ...declared,
});
const hosts = async (t) => {
  const state = {
    version: 1,
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      // Described: every column it has is declared.
      x_order: {
        entitySet: 'x_orders',
        idColumn: 'x_orderid',
        nameColumn: 'x_name',
        fields: { x_name: { type: 'string' }, x_total: { type: 'integer' }, x_buyer: { type: 'lookup' } },
        relationships: { x_Buyer: { from: 'x_buyer', to: 'contactid', entity: 'contact', many: false } },
      },
      x_team: described('x_team', { ownership: 'OrganizationOwned' }),
      x_case: described('x_case', { ownership: 'UserOwned' }),
      // A Solution that exports only a part of the table.
      x_part: described('x_part', { ownership: 'UserOwned', schemaComplete: false }),
      // Undescribed: nothing says which columns it has.
      x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' },
    },
    tables: {
      contact: [{ contactid: ALEX, fullname: 'Alex', firstname: 'Alex', statecode: 0 }],
      x_order: [{ x_orderid: ORDER, x_name: 'First', x_total: 5, x_buyer: ALEX, x_legacy: 'kept' }],
      x_team: [],
      x_case: [],
      x_part: [],
      x_note: [],
    },
  };
  return startAdminHosts(t, { portal: { initial: state }, standalone: { initial: structuredClone(state) } });
};
const query = (options) => `?${new URLSearchParams(options)}`;
const refused = (name, answer, parameter) => {
  assert.equal(answer.status, 400, `${name}: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body.error.parameter, parameter, name);
  assert.match(answer.body.error.code, /^[A-Z][A-Za-z]+$/, name);
  assert.ok(answer.body.error.message, name);
};

test('a missing record answers 404 NotFound on both hosts', async (t) => {
  for (const { name, call } of await hosts(t)) {
    const missing = await call('GET', `/api/records/contact/${MISSING}`);
    assert.deepEqual([missing.status, missing.body.error.code], [404, 'NotFound'], name);
    assert.equal((await call('GET', `/api/records/contact/${ALEX}`)).body.fullname, 'Alex', name);
  }
});

test('a write naming a column its described table does not have is refused and stores nothing', async (t) => {
  for (const { name, sim, call } of await hosts(t)) {
    const rows = () => sim.store.tableRows('contact').length;
    const before = rows();
    const body = { firstname: 'Alice', x_nonsense: 'kept' };
    refused(name, await call('POST', '/api/records/contact', { body }), 'x_nonsense');
    refused(name, await call('PATCH', `/api/records/contact/${ALEX}`, { body: { x_nonsense: 1 } }), 'x_nonsense');
    refused(name, await call('POST', '/api/records/x_order', { body: { x_nmae: 'Typo' } }), 'x_nmae');
    assert.equal(rows(), before, name);
    assert.equal((await call('GET', `/api/records/contact/${ALEX}`)).body.x_nonsense, undefined, name);
  }
});

test('columns the runtime knows from any source stay writable', async (t) => {
  for (const { name, call } of await hosts(t)) {
    const accept = async (method, path, body) => {
      const answer = await call(method, path, { body });
      assert.ok(answer.status < 300, `${name} ${path}: ${JSON.stringify(answer.body)}`);
    };
    await accept('POST', '/api/records/contact', { firstname: 'Bo', adx_identity_username: 'bo' });
    await accept('POST', '/api/records/x_order', { x_name: 'Bound', 'x_Buyer@odata.bind': `/contacts(${ALEX})` });
    // A stored row already has x_legacy; x_note describes no columns at all.
    await accept('PATCH', `/api/records/x_order/${ORDER}`, { x_legacy: 'changed' });
    await accept('POST', '/api/records/x_note', { x_anything: 1 });
  }
});

test('owner columns are known unless the metadata says that no user owns the rows', async (t) => {
  for (const { name, call } of await hosts(t))
    for (const column of ['ownerid', '_ownerid_value', 'owningbusinessunit', '_owningbusinessunit_value']) {
      const select = (table) => call('GET', `/api/records/${table}${query({ $select: column })}`);
      // The mapping of x_order declares no ownership.
      for (const table of ['x_order', 'x_case', 'contact'])
        assert.equal((await select(table)).status, 200, `${name} ${table} ${column}`);
      refused(`${name} ${column}`, await select('x_team'), '$select');
    }
});

test('a table that a Solution exports in part refuses the other columns and says why', async (t) => {
  for (const { name, call } of await hosts(t)) {
    const typo = await call('POST', '/api/records/x_part', { body: { x_nmae: 'Typo' } });
    refused(name, typo, 'x_nmae');
    assert.match(typo.body.error.message, /in the part of it that the Solution sources export\. Declare it/);
    refused(name, await call('GET', `/api/records/x_part${query({ $filter: 'x_nmae eq 1' })}`), '$filter');
    const body = { x_name: 'Known', statecode: 0 };
    assert.equal((await call('POST', '/api/records/x_part', { body })).status, 201, name);
  }
});

test('a list query naming an unknown column is refused and names its option', async (t) => {
  const fetchXml = (inner) => `<fetch><entity name="x_order">${inner}</entity></fetch>`;
  const cases = [
    ['contact', { $filter: 'x_nonsense eq 1' }, '$filter'],
    ['x_order', { $select: 'x_name,x_nonsense' }, '$select'],
    ['x_order', { $orderby: 'x_nonsense desc' }, '$orderby'],
    ['x_order', { $filter: 'x_Buyer/x_nonsense eq 1' }, '$filter'],
    ['x_order', { $expand: 'x_Nobody' }, '$expand'],
    ['x_order', { $expand: 'x_Buyer($select=x_nonsense)' }, '$expand'],
    ['x_order', { $apply: 'aggregate(x_nonsense with sum as total)' }, '$apply'],
    ['x_order', { $filter: 'x_name eq' }, '$filter'],
    ['x_order', { fetchXml: fetchXml('<attribute name="x_nonsense"/>') }, 'fetchXml'],
    [
      'x_order',
      { fetchXml: fetchXml('<filter><condition attribute="x_nonsense" operator="null"/></filter>') },
      'fetchXml',
    ],
    [
      'x_order',
      {
        fetchXml: fetchXml(
          '<link-entity name="contact" from="contactid" to="x_buyer"><attribute name="x_nonsense"/></link-entity>',
        ),
      },
      'fetchXml',
    ],
    ['x_order', { $top: 'abc' }, '$top'],
    ['x_order', { page: '1', sort: 'x_nonsense' }, 'sort'],
    ['x_order', { page: '1', sort: 'x_name', order: 'up' }, 'order'],
  ];
  let checked = 0;
  for (const { name, call } of await hosts(t))
    for (const [table, options, parameter] of cases) {
      const answer = await call('GET', `/api/records/${table}${query(options)}`);
      refused(`${name} ${JSON.stringify(options)}`, answer, parameter);
      checked++;
    }
  assert.equal(checked, 2 * cases.length);
});

test('list queries over known columns still answer', async (t) => {
  const cases = [
    { $filter: "x_name eq 'First' and x_total gt 1", $select: 'x_name', $orderby: 'x_total desc', $top: '5' },
    { $filter: "x_Buyer/firstname eq 'Alex'", $expand: 'x_Buyer($select=firstname)' },
    { $filter: `_x_buyer_value eq ${ALEX}` },
    { $filter: "x_legacy eq 'kept'", $count: 'true' },
    { $filter: 'x_total eq @n', '@n': '5' },
    { $apply: 'aggregate(x_total with sum as total)' },
    {
      fetchXml:
        '<fetch><entity name="x_order"><attribute name="x_name"/><link-entity name="contact" from="contactid" to="x_buyer" alias="b"><attribute name="fullname"/></link-entity></entity></fetch>',
    },
  ];
  for (const { name, call } of await hosts(t))
    for (const options of cases) {
      const answer = await call('GET', `/api/records/x_order${query(options)}`);
      assert.equal(answer.status, 200, `${name} ${JSON.stringify([options, answer.body])}`);
      assert.equal(answer.body.value.length, 1, `${name} ${JSON.stringify(options)}`);
    }
});

test('paging takes integers in range; a page past the end answers the last one', async (t) => {
  for (const { name, call } of await hosts(t)) {
    refused(name, await call('GET', '/api/records/contact?page=abc'), 'page');
    refused(name, await call('GET', '/api/records/contact?page=0'), 'page');
    refused(name, await call('GET', '/api/records/contact?page=1&pageSize=100000'), 'pageSize');
    refused(name, await call('GET', '/api/records/contact?page=abc&pageSize=100000'), 'pageSize');
    const last = await call('GET', '/api/records/contact?page=99&pageSize=100');
    assert.deepEqual([last.status, last.body.page, last.body.total], [200, 1, 1], name);
  }
});

test('an unknown query parameter is refused on the record, audit, permission and trace routes', async (t) => {
  for (const { name, call } of await hosts(t)) {
    refused(name, await call('GET', '/api/records/contact?pagesize=5'), 'pagesize');
    refused(name, await call('GET', `/api/records/contact/${ALEX}?nonsense=1`), 'nonsense');
    for (const route of ['/trace', '/trace/spans', '/trace/stats', '/trace/settings'])
      refused(`${name} ${route}`, await call('GET', `/api${route}?nonsense=1`), 'nonsense');
    refused(name, await call('GET', '/api/trace?pageSize=abc'), 'pageSize');
    if (name !== 'power-pages') continue;
    refused(name, await call('GET', '/api/permissions?nonsense=1'), 'nonsense');
    refused(name, await call('GET', '/api/audit?limit=abc'), 'limit');
    refused(name, await call('GET', '/api/audit?page=abc'), 'page');
    refused(name, await call('GET', '/api/audit?pageSize=101'), 'pageSize');
    assert.equal((await call('GET', '/api/audit?page=99&pageSize=100')).body.page, 1);
  }
});

test('a table permission must name a table of the runtime', async (t) => {
  const [{ call, sim }] = await hosts(t);
  const permission = (entity) => ({ entity, roles: ['Anonymous Users'], read: true });
  refused('POST', await call('POST', '/api/permissions', { body: permission('x_missing') }), 'entity');
  assert.deepEqual(sim.store.state.permissions, []);
  for (const entity of ['x_order', 'x_orders', '*'])
    assert.equal(
      (await call('POST', '/api/permissions', { body: { id: `p${entity.length}`, ...permission(entity) } })).status,
      201,
      entity,
    );
  refused('PATCH', await call('PATCH', '/api/permissions/p7', { body: { entity: 'x_missing' } }), 'entity');
});

test('the refresh routes take the token and refuse a body that is no JSON object before they refresh', async (t) => {
  for (const { name, call } of await hosts(t))
    for (const route of ['/api/pack-rules/refresh', '/api/datasets/items/refresh']) {
      for (const body of ['{bad', '[]', '"text"']) {
        const answer = await call('POST', route, { body });
        assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidRequest'], `${name} ${route} ${body}`);
      }
      for (const headers of [{}, { 'x-sim-csrf': 'wrong' }])
        assert.equal(
          (await call('POST', route, { token: false, headers, body: '{bad' })).status,
          403,
          `${name} ${route}`,
        );
    }
});
