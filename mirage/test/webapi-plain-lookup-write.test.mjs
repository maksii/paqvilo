// @test-kind observation: portal Web API recorded 2026-12-22, two runs: a bare id for a lookup or the owner is refused under every name, on POST and PATCH alike, and nothing of the request is written; invented schema and data
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId, CONTACT } from './support/ticket-forms-site.mjs';

const CUSTOMER = rowId('a', 2);
const TICKET = `/_api/x_tickets(${rowId('d', 1)})`;
const EVERY_NAME = 'x_name,x_customerref,x_region,x_Region,_x_customerref_value,ownerid,_ownerid_value';
const OBSERVED = {
  webApiCdsErrorCode: 'cdscode',
  webApiInnerError: 'dataverse-errors',
  evidence: 'invented site',
};
const DIRECT = 'CRM do not support direct update of Entity Reference properties, Use Navigation properties instead.';
const payload = (method, detail, set = method === 'POST' ? 'x_tickets' : '') =>
  `Error identified in Payload provided by the user for Entity :'${set}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : ${detail}`;
const primitive = (method, name) =>
  payload(
    method,
    `Microsoft.OData.ODataException: A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property '${name}'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.`,
  );

// x_region is a lookup whose navigation property has a capital: x_Region.
function withRegion(state) {
  const { fields, relationships } = state.mappings.x_ticket;
  fields.x_region = { dataverseType: 'lookup', targets: ['x_customer'] };
  relationships.x_Region = { ...relationships.x_customerref, from: 'x_region', schemaName: 'x_region_tickets' };
}
const site = (t, fields, { mutate = () => {}, settings = {}, observed = OBSERVED } = {}) =>
  ticketSite(t, {
    settings: { 'Webapi/x_ticket/fields': fields, 'Webapi/error/innererror': 'true', ...settings },
    mutate(state) {
      withRegion(state);
      mutate(state);
    },
    options: { observed },
  });
const writes = [
  ['POST', '/_api/x_tickets'],
  ['PATCH', TICKET],
];

test('a listed lookup or owner name with a bare id is refused by the recorded code', async (t) => {
  const { api, rows } = await site(t, EVERY_NAME);
  const before = rows('x_ticket');
  for (const [name, code, cdscode, inner] of [
    ['x_customerref', '9004010D', '0x80048d19', (method) => primitive(method, 'x_customerref')],
    ['x_Region', '9004010D', '0x80048d19', (method) => primitive(method, 'x_Region')],
    [
      'x_region',
      '9004010D',
      '0x80048d19',
      (method) =>
        payload(
          method,
          "Microsoft.Crm.CrmException: Invalid property 'x_region' was found in entity 'Microsoft.Dynamics.CRM.x_ticket'.",
          '',
        ),
    ],
    ['_x_customerref_value', '9004010D', '0x80060888', () => DIRECT],
    ['_ownerid_value', '9004010D', '0x80060888', () => DIRECT],
    ['ownerid', '90040100', undefined, null],
  ])
    for (const [method, route] of writes) {
      const { status, json, text } = await api(route, method, { x_name: 'After', [name]: CUSTOMER });
      const label = `${method} ${name}: ${text}`;
      assert.equal(status, 400, label);
      assert.equal(json.error.code, code, label);
      assert.equal(json.error.cdscode, cdscode, label);
      assert.equal(
        json.error.message,
        code === '90040100'
          ? 'Attribute ownerid cannot be found for table x_ticket.'
          : 'Common Data Service error occurred.',
        label,
      );
      if (inner) {
        assert.equal(json.error.innererror.code, cdscode, label);
        assert.ok(json.error.innererror.message.startsWith(inner(method)), label);
      }
    }
  assert.deepEqual(rows('x_ticket'), before);
});

test('a write under the wildcard list answers like a full list', async (t) => {
  const { api, rows } = await site(t, '*');
  const before = rows('x_ticket');
  for (const [name, code, cdscode] of [
    ['x_customerref', '9004010D', '0x80048d19'],
    ['x_Region', '9004010D', '0x80048d19'],
    ['x_region', '9004010D', '0x80048d19'],
    ['_x_customerref_value', '9004010D', '0x80060888'],
    ['ownerid', '90040100', undefined],
  ])
    for (const [method, route] of writes) {
      const { status, json, text } = await api(route, method, { x_name: 'After', [name]: CUSTOMER });
      assert.deepEqual(
        [status, json.error.code, json.error.cdscode],
        [400, code, cdscode],
        `${method} ${name}: ${text}`,
      );
    }
  assert.deepEqual(rows('x_ticket'), before);
});

test('a name the list does not hold is refused by the name as sent', async (t) => {
  const { api, rows } = await site(t, 'x_name,x_region');
  const before = rows('x_ticket');
  for (const name of [
    'x_customerref',
    'x_Region',
    'x_Region@odata.bind',
    'x_customerref@odata.bind',
    'x_party_contact@odata.bind',
    '_x_region_value',
    '_x_customerref_value',
    'ownerid',
    '_ownerid_value',
    'ownerid@odata.bind',
  ])
    for (const [method, route] of writes) {
      // The named row exists: a missing one is refused before the list is asked.
      const row = name.startsWith('x_party_contact') ? `/contacts(${CONTACT})` : `/x_customers(${CUSTOMER})`;
      const value = name.endsWith('@odata.bind') ? row : CUSTOMER;
      const { status, json, text } = await api(route, method, { x_name: 'After', [name]: value });
      assert.equal(status, 403, `${method} ${name}: ${text}`);
      assert.equal(json.error.code, '90040101', name);
      const sent = name.replace('@odata.bind', '');
      assert.equal(json.error.message, `Attribute ${sent} in table x_ticket is not enabled for Web Api.`);
    }
  assert.deepEqual(rows('x_ticket'), before);
});

// @test-kind observation: recorded 2026-12-31 and 2027-01-01, two runs: a bind that the list does not hold and whose row is missing answers the 404 of the row (replay case portal-webapi/upstream-refusal-order "without:PATCH bind: missing target")
test('a bind that the list does not hold answers 404 when its row is missing', async (t) => {
  const { api, rows } = await site(t, 'x_name,x_region');
  const before = rows('x_ticket');
  for (const [method, route] of writes) {
    const body = { x_name: 'After', 'x_party_contact@odata.bind': `/contacts(${CUSTOMER})` };
    const { status, json, text } = await api(route, method, body);
    assert.equal(status, 404, `${method}: ${text}`);
    assert.equal(json.error.code, '9004010D');
    assert.equal('cdscode' in json.error, false);
  }
  assert.deepEqual(rows('x_ticket'), before);
});

// The export of a table names the owner's navigation after its column and leads it to the owner table.
function withExportedOwner(state) {
  state.mappings.x_ticket.fields.ownerid = { dataverseType: 'owner' };
  state.mappings.x_ticket.relationships.OwnerId = { entity: 'owner', from: 'ownerid', to: 'ownerid', many: false };
  state.settings.associationPermissions = 'enforce';
}
const bindOwner = async ({ app, api }) => {
  const [{ systemuserid }] = app.store.snapshot().tables.systemuser;
  const body = { x_name: 'After', 'ownerid@odata.bind': `/systemusers(${systemuserid})` };
  const answers = [];
  for (const [method, route] of writes) answers.push(await api(route, method, body));
  return { systemuserid, answers };
};

test('an owner bind without a permission on the user table is an association refusal', async (t) => {
  for (const mutate of [withExportedOwner, (state) => (state.settings.associationPermissions = 'enforce')]) {
    const started = await site(t, 'x_name,ownerid', { mutate });
    const before = started.rows('x_ticket');
    const { answers } = await bindOwner(started);
    for (const { status, json, text } of answers) {
      assert.equal(status, 403, text);
      assert.equal(json.error.code, '90040106');
      assert.equal(
        json.error.message,
        'You don\u2019t have permission to associate or disassociate table systemuser to x_ticket',
      );
    }
    assert.deepEqual(started.rows('x_ticket'), before);
  }
});

test('locally authored permissions refuse the same owner bind with the same answer', async (t) => {
  const started = await site(t, 'x_name,ownerid');
  const before = started.rows('x_ticket');
  const { answers } = await bindOwner(started);
  for (const { status, json, text } of answers) {
    assert.equal(status, 403, text);
    assert.deepEqual(json.error, {
      code: '90040106',
      message: 'You don\u2019t have permission to associate or disassociate table systemuser to x_ticket',
    });
  }
  assert.deepEqual(started.rows('x_ticket'), before);
});

// @test-kind contract: with Append on the user table the bind sets the owner; the granted case was not recorded
test('an owner bind with a permission on the user table sets the owner', async (t) => {
  const started = await site(t, 'x_name,ownerid', {
    mutate(state) {
      withExportedOwner(state);
      state.permissions.push({
        id: 'member-user',
        entity: 'systemuser',
        scope: 'global',
        roles: ['Member'],
        operations: ['append'],
      });
    },
  });
  const { systemuserid, answers } = await bindOwner(started);
  for (const { status, text } of answers) assert.equal(status, 204, text);
  const owned = started.rows('x_ticket').filter((row) => row.x_name === 'After');
  assert.equal(owned.length, 2);
  for (const row of owned) assert.equal(row.ownerid.id, systemuserid);
});

// @test-kind contract: a table declared organization-owned has no owner column; the portal's answer was not recorded
test('an owner bind on an organization-owned table is refused and stores nothing', async (t) => {
  const started = await site(t, 'x_name,ownerid', {
    mutate(state) {
      Object.assign(state.mappings.x_ticket, { ownership: 'OrganizationOwned', schemaComplete: true });
      state.permissions.push({
        id: 'member-user',
        entity: 'systemuser',
        scope: 'global',
        roles: ['Member'],
        operations: ['append', 'read'],
      });
    },
  });
  const before = started.rows('x_ticket');
  const { answers } = await bindOwner(started);
  for (const { status, text } of answers) assert.equal(status, 400, text);
  assert.deepEqual(started.rows('x_ticket'), before);
});

// @test-kind contract: a malformed navigation is found before an undeclared name, and that before a direct update, as the payload reader of the Dataverse Web API orders them; a request with two of them was not recorded
test('of several bare ids in one request the first fault of the payload reader answers', async (t) => {
  const { api } = await site(t, EVERY_NAME);
  const body = { _x_customerref_value: CUSTOMER, x_region: CUSTOMER, x_Region: CUSTOMER };
  const { json } = await api(TICKET, 'PATCH', body);
  assert.match(json.error.innererror.message, /PrimitiveValue.*'x_Region'/);
});

// @test-kind contract: the lookups that every table carries follow the recorded refusal of a lookup, also when the sources do not declare them; the portal's answer for createdby was not recorded
test('a bare id for a system lookup that the sources do not declare writes nothing', async (t) => {
  const { api, rows } = await site(t, 'x_name,createdby,modifiedby,owninguser');
  const before = rows('x_ticket');
  for (const name of ['createdby', 'modifiedby', 'owninguser'])
    for (const [method, route] of writes) {
      const { status, json, text } = await api(route, method, { x_name: 'After', [name]: CUSTOMER });
      assert.deepEqual([status, json?.error.cdscode], [400, '0x80048d19'], `${method} ${name}: ${text}`);
    }
  assert.deepEqual(rows('x_ticket'), before);
});

// @test-kind unproven: the listing of a $ref was not recorded; a lookup column keeps enabling its navigation there
test('a $ref of a navigation stays enabled by its lookup column', async (t) => {
  const { api, rows } = await site(t, 'x_name,x_region');
  const link = { '@odata.id': `/_api/x_customers(${CUSTOMER})` };
  const { status, text } = await api(`${TICKET}/x_Region/$ref`, 'PUT', link);
  assert.equal(status, 204, text);
  assert.equal(rows('x_ticket')[0].x_region.id, CUSTOMER);
});

// @test-kind contract: other request shapes with a bare id (one property, a nested row, a row through a collection) follow the recorded refusal; bind, nested record and null keep working; those requests were not recorded
test('a lookup column takes a reference only through its bind, a deep insert or null', async (t) => {
  const site = await ticketSite(t, {
    settings: { 'Webapi/x_ticket/fields': 'x_name,x_customerref,x_party,x_party_contact,ownerid' },
  });
  const customer = rowId('a', 2);
  const ticket = `/_api/x_tickets(${rowId('d', 1)})`;
  const before = site.rows('x_ticket');
  for (const [label, route, method, body, code = '9004010D'] of [
    ['create', '/_api/x_tickets', 'POST', { x_name: 'Plain', x_customerref: customer }],
    ['create, polymorphic', '/_api/x_tickets', 'POST', { x_name: 'Plain', x_party: CONTACT }],
    ['update', ticket, 'PATCH', { x_customerref: customer }],
    ['update, polymorphic', ticket, 'PATCH', { x_party: CONTACT }],
    ['owner, which the sources do not declare', ticket, 'PATCH', { ownerid: CONTACT }, '90040100'],
    ['not an id', ticket, 'PATCH', { x_customerref: 'Fabrikam' }],
    ['one property', `${ticket}/x_party`, 'PUT', { value: CONTACT }],
    [
      'through a collection',
      `/_api/x_customers(${customer})/x_customer_tickets`,
      'POST',
      { x_name: 'Plain', x_party: CONTACT },
    ],
    [
      'nested row',
      '/_api/x_customers',
      'POST',
      { x_name: 'Nested', x_customer_tickets: [{ x_name: 'Plain', x_party: CONTACT }] },
    ],
  ]) {
    const refused = await site.api(route, method, body);
    assert.equal(refused.status, 400, `${label}: ${refused.text}`);
    assert.equal(refused.json.error.code, code, label);
  }
  assert.deepEqual(site.rows('x_ticket'), before);
  assert.equal(site.rows('x_customer').length, 2);

  for (const [body, column, expected] of [
    [{ 'x_customerref@odata.bind': `/x_customers(${customer})` }, 'x_customerref', customer],
    [{ 'x_party_contact@odata.bind': `/contacts(${CONTACT})` }, 'x_party', CONTACT],
    [{ x_party: null }, 'x_party', undefined],
    [{ x_customerref: null }, 'x_customerref', undefined],
    [{ 'x_customerref@odata.bind': `/x_customers(${customer})` }, 'x_customerref', customer],
  ]) {
    const written = await site.api(ticket, 'PATCH', body);
    assert.equal(written.status, 204, `${JSON.stringify(body)}: ${written.text}`);
    assert.equal(site.rows('x_ticket')[0][column]?.id, expected, JSON.stringify(body));
  }
  // Recorded 2026-12-24, two runs: a bind of null is answered with 500, and the lookup stays.
  const cleared = await site.api(ticket, 'PATCH', { 'x_customerref@odata.bind': null });
  assert.deepEqual([cleared.status, cleared.json.error.code], [500, '9004010A'], cleared.text);
  assert.equal(site.rows('x_ticket')[0].x_customerref?.id, customer);
  const inserted = await site.api('/_api/x_tickets', 'POST', {
    x_name: 'Deep',
    x_customerref: { x_name: 'Northwind' },
  });
  assert.equal(inserted.status, 204, inserted.text);
  assert.ok(site.rows('x_customer').some((row) => row.x_name === 'Northwind'));
});

test('a lookup outside the allowed fields keeps the field refusal', async (t) => {
  const site = await ticketSite(t, { settings: { 'Webapi/x_ticket/fields': 'x_name' } });
  const refused = await site.api(`/_api/x_tickets(${rowId('d', 1)})`, 'PATCH', { x_customerref: rowId('a', 2) });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, '90040101');
});
