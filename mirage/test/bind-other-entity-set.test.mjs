// @test-kind observation: recorded live 2026-12-22, two equal runs: a lookup bound through the entity set of another table with an ID of its own table (update, create and update in a change set of the Dataverse Web API; update and create of the portal Web API), and a set that does not exist on both; a portal $ref through another set, with an ID of the lookup's table, with an ID of that set, and through a set that does not exist
import test from 'node:test';
import assert from 'node:assert/strict';
import { fault, startPortalAndDataverse } from './portal-dataverse-site-fixture.mjs';

const id = (kind, n = 1) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ORDER, REGION] = [id(1), id(2)];
const text = { dataverseType: 'nvarchar' };
const table = (name, fields = {}, relationships = {}) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const start = (t, options) =>
  startPortalAndDataverse(t, {
    webApi: { x_order: 'x_name,x_regionref,_x_regionref_value', x_region: 'x_name', x_tag: 'x_name' },
    initial: {
      mappings: {
        x_order: table(
          'x_order',
          { x_regionref: { dataverseType: 'lookup', targets: ['x_region'] } },
          { x_regionref: { entity: 'x_region', from: 'x_regionref', to: 'x_regionid', many: false } },
        ),
        x_region: table('x_region'),
        x_tag: table('x_tag'),
      },
      tables: {
        x_order: [{ x_orderid: ORDER, x_name: 'O1' }],
        x_region: [{ x_regionid: REGION, x_name: 'North' }],
        x_tag: [{ x_tagid: id(3), x_name: 'Tag' }],
      },
    },
    ...options,
  });
const bind = (set, key = REGION, extra = {}) => ({ ...extra, 'x_regionref@odata.bind': `/${set}(${key})` });

const lanes = {
  'Dataverse Web API': (site) => site.organization,
  'portal Web API': (site) => site.portal,
};
for (const [lane, sender] of Object.entries(lanes))
  test(`${lane}: a bind reads its ID in the table of the lookup, whichever existing set it names`, async (t) => {
    const site = await start(t);
    const send = sender(site);
    const region = (row) => [row.x_regionref?.id, row.x_regionref?.logical_name];
    for (const set of ['x_tags', 'accounts', 'x_regions']) {
      const [order] = site.rows('x_order');
      order.x_regionref = null;
      const updated = await send('PATCH', `x_orders(${ORDER})`, bind(set));
      assert.equal(updated.status, 204, `${set}: ${updated.text}`);
      assert.deepEqual(region(site.rows('x_order')[0]), [REGION, 'x_region'], set);
      const name = `from ${set}`;
      const created = await send('POST', 'x_orders', bind(set, REGION, { x_name: name }));
      assert.equal(created.status, 204, `${set}: ${created.text}`);
      assert.deepEqual(region(site.rows('x_order').find((row) => row.x_name === name)), [REGION, 'x_region'], set);
    }
    const read = await send('GET', `x_orders(${ORDER})?$select=x_name,_x_regionref_value`);
    assert.equal(read.json?._x_regionref_value, REGION, read.text);
    // The finding names the set of the link and the one of the lookup; the matching set reports nothing.
    const findings = await site.findings('BIND_ENTITY_SET_UNEXPECTED');
    assert.deepEqual(
      findings.map(({ table: of, navigation, entitySet, expectedEntitySet, severity }) => [
        of,
        navigation,
        entitySet,
        expectedEntitySet,
        severity,
      ]),
      ['x_tags', 'x_tags', 'accounts', 'accounts'].map((set) => [
        'x_order',
        'x_regionref',
        set,
        'x_regions',
        'warning',
      ]),
    );
  });

const changeSet = (path, body) =>
  [
    '--b',
    'Content-Type: multipart/mixed; boundary=c',
    '',
    '--c',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    'Content-ID: 1',
    '',
    `PATCH ${path} HTTP/1.1`,
    'Content-Type: application/json',
    '',
    JSON.stringify(body),
    '--c--',
    '--b--',
    '',
  ].join('\r\n');

test('an update in a change set binds and refuses as a single one', async (t) => {
  const site = await start(t);
  const batch = (set) =>
    site.organization('POST', '$batch', changeSet(`/api/data/v9.2/x_orders(${ORDER})`, bind(set)), {
      'content-type': 'multipart/mixed; boundary=b',
    });
  const refused = await batch('x_unknowns');
  assert.match(refused.text, /HTTP\/1\.1 400 Bad Request/);
  assert.match(refused.text, /0x80060888.*Resource not found for the segment 'x_unknowns' provided in the URL\./);
  assert.equal(site.rows('x_order')[0].x_regionref ?? null, null);
  const bound = await batch('x_tags');
  assert.equal(bound.status, 200);
  assert.match(bound.text, /HTTP\/1\.1 204 No Content/);
  assert.equal(site.rows('x_order')[0].x_regionref.id, REGION);
});

test('a set that does not exist is refused on both lanes and nothing is written', async (t) => {
  // The portal's answer does not depend on the observed reference errors of a site.
  for (const observed of [undefined, { webApiReferenceErrors: 'unexpected' }]) {
    const site = await start(t, { observed });
    const before = structuredClone(site.rows('x_order'));
    for (const [method, path] of [
      ['PATCH', `x_orders(${ORDER})`],
      ['POST', 'x_orders'],
    ]) {
      const body = bind('x_unknowns', REGION, { x_name: 'changed' });
      assert.deepEqual(fault(await site.organization(method, path, body)), [
        400,
        '0x80060888',
        "URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment 'x_unknowns' provided in the URL.",
      ]);
      assert.deepEqual(fault(await site.portal(method, path, body)), [
        500,
        '9004010A',
        'An unexpected error occurred while processing the request',
      ]);
    }
    assert.deepEqual(site.rows('x_order'), before);
    // An observed site checks the row in the table of the lookup too.
    assert.equal((await site.portal('PATCH', `x_orders(${ORDER})`, bind('x_tags'))).status, 204);
  }
});

test('a portal $ref reads its ID in the table of the lookup too', async (t) => {
  // The answers do not depend on the observed reference errors of a site.
  for (const observed of [undefined, { webApiReferenceErrors: 'unexpected' }]) {
    const site = await start(t, { observed });
    const put = (set, key) => {
      const link = { '@odata.id': `${site.app.url}/_api/${set}(${key})` };
      return site.portal('PUT', `x_orders(${ORDER})/x_regionref/$ref`, link);
    };
    const region = () => site.rows('x_order')[0].x_regionref ?? null;
    const own = await put('x_tags', id(3));
    assert.deepEqual(fault(own).slice(0, 2), [404, '9004010D'], own.text);
    const unknown = await put('x_unknowns', REGION);
    assert.deepEqual(fault(unknown).slice(0, 2), [400, '9004010D'], unknown.text);
    assert.equal(region(), null);
    const bound = await put('x_tags', REGION);
    assert.equal(bound.status, 204, bound.text);
    assert.deepEqual([region().id, region().logical_name], [REGION, 'x_region']);
  }
});

// @test-kind security: the visitor needs AppendTo on the table the lookup points to, not on the table the link names
test('the table permission on the lookup table applies when the link names another set', async (t) => {
  const site = await start(t);
  const state = structuredClone(site.app.store.snapshot());
  state.permissions = state.permissions.map((rule) =>
    rule.entity === 'x_region' ? { ...rule, operations: ['read'] } : rule,
  );
  state.settings.associationPermissions = 'enforce';
  await site.app.store.replaceState(state);
  const direct = await site.portal('PATCH', `x_orders(${ORDER})`, bind('x_regions'));
  const other = await site.portal('PATCH', `x_orders(${ORDER})`, bind('x_tags'));
  assert.equal(direct.status, 403);
  assert.deepEqual(fault(other), fault(direct));
  const link = { '@odata.id': `${site.app.url}/_api/x_tags(${REGION})` };
  assert.equal((await site.portal('PUT', `x_orders(${ORDER})/x_regionref/$ref`, link)).status, 403);
  assert.equal(site.rows('x_order')[0].x_regionref ?? null, null);
});
