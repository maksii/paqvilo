// @test-kind unproven: the portal hands a lookup written as a bare id to Dataverse, which takes a reference only through @odata.bind; the status follows the recorded refusal of _<column>_value and the portal's own answer to a bare id was not captured
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId, CONTACT } from './support/ticket-forms-site.mjs';

test('a lookup column takes a reference only through its bind, a deep insert or null', async (t) => {
  const site = await ticketSite(t, {
    settings: { 'Webapi/x_ticket/fields': 'x_name,x_customerref,x_party,x_party_contact,ownerid' },
  });
  const customer = rowId('a', 2);
  const ticket = `/_api/x_tickets(${rowId('d', 1)})`;
  const before = site.rows('x_ticket');
  for (const [label, route, method, body] of [
    ['create', '/_api/x_tickets', 'POST', { x_name: 'Plain', x_customerref: customer }],
    ['create, polymorphic', '/_api/x_tickets', 'POST', { x_name: 'Plain', x_party: CONTACT }],
    ['update', ticket, 'PATCH', { x_customerref: customer }],
    ['update, polymorphic', ticket, 'PATCH', { x_party: CONTACT }],
    ['owner, which the sources do not declare', ticket, 'PATCH', { ownerid: CONTACT }],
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
    assert.equal(refused.json.error.code, '9004010D', label);
  }
  assert.deepEqual(site.rows('x_ticket'), before);
  assert.equal(site.rows('x_customer').length, 2);

  for (const [body, column, expected] of [
    [{ 'x_customerref@odata.bind': `/x_customers(${customer})` }, 'x_customerref', customer],
    [{ 'x_party_contact@odata.bind': `/contacts(${CONTACT})` }, 'x_party', CONTACT],
    [{ x_party: null }, 'x_party', undefined],
    [{ x_customerref: null }, 'x_customerref', undefined],
    [{ 'x_customerref@odata.bind': `/x_customers(${customer})` }, 'x_customerref', customer],
    [{ 'x_customerref@odata.bind': null }, 'x_customerref', undefined],
  ]) {
    const written = await site.api(ticket, 'PATCH', body);
    assert.equal(written.status, 204, `${JSON.stringify(body)}: ${written.text}`);
    assert.equal(site.rows('x_ticket')[0][column]?.id, expected, JSON.stringify(body));
  }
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
