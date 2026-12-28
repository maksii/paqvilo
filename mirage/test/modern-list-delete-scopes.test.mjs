// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, for a row of the Parent scope that a signed-in contact may read and not delete: the Delete of a modern list posts EntityReference and is refused with 403 and the portal's text, and the row stays; the other scopes are held to the same answer
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import { CONTACT, OTHER_CONTACT, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const REFUSED = [
  403,
  'application/json; charset=utf-8',
  '{"Message":"Permission Denied. You do not have the appropriate Table Permissions to delete this record."}',
];
const [OWN, FOREIGN, LOOSE] = [1, 2, 3].map((number) => rowId('d', number));
const lookup = (id, table) => ({ id, logical_name: table });
const reference = (table) => ({ dataverseType: 'lookup', targets: [table] });

/** Every row of x_ticket and contact may be read; `rules` hold the only rights to delete. */
async function site(t, rules) {
  const { app, rows } = await ticketSite(t, {
    mutate(state) {
      const { mappings, tables } = state;
      mappings.account = { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' };
      Object.assign(mappings.x_ticket.fields, {
        x_contactref: reference('contact'),
        x_accountref: reference('account'),
      });
      mappings.x_customer.fields.x_contactref = reference('contact');
      tables.account = [1, 2].map((number) => ({ accountid: rowId('f', number), name: `Account ${number}` }));
      for (const [index, contact] of [CONTACT, OTHER_CONTACT].entries()) {
        tables.contact[index].parentcustomerid = lookup(rowId('f', index + 1), 'account');
        tables.x_customer[index].x_contactref = lookup(contact, 'contact');
        tables.x_ticket[index].x_contactref = lookup(contact, 'contact');
        tables.x_ticket[index].x_accountref = lookup(rowId('f', index + 1), 'account');
      }
      tables.x_ticket.push({ x_ticketid: LOOSE, x_name: 'Ticket 3' });
      state.permissions = [
        ...['x_ticket', 'contact'].map((entity) => ({
          id: `read-${entity}`,
          entity,
          scope: 'global',
          roles: ['Member'],
          operations: ['read'],
        })),
        ...rules.map((rule) => ({ roles: ['Member'], operations: ['read', 'delete'], ...rule })),
      ];
    },
  });
  const remove = async (table, id) => {
    const answer = await fetch(`${app.url}/_services/entity-grid-delete/site`, {
      method: 'POST',
      headers: {
        ...signInHeaders(app, CONTACT, { roles: ['Member'] }),
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        __RequestVerificationToken: app.portalToken,
      },
      body: JSON.stringify({ EntityReference: { Id: id, LogicalName: table } }),
    });
    return [answer.status, answer.headers.get('content-type'), await answer.text()];
  };
  return { remove, ids: (table) => rows(table).map((row) => row[`${table}id`]) };
}

const SCOPES = {
  Contact: [{ id: 'own', entity: 'x_ticket', scope: 'contact', field: 'x_contactref' }],
  Account: [{ id: 'own', entity: 'x_ticket', scope: 'account', field: 'x_accountref' }],
  Parent: [
    { id: 'customer', entity: 'x_customer', scope: 'contact', field: 'x_contactref' },
    {
      id: 'child',
      entity: 'x_ticket',
      scope: 'parent',
      parentPermissionId: 'customer',
      relationship: { entity: 'x_customer', from: 'x_customerref', to: 'x_customerid' },
    },
  ],
};
for (const [scope, rules] of Object.entries(SCOPES))
  test(`${scope} scope: only the own row is deleted, a readable foreign or unrelated row stays`, async (t) => {
    const { remove, ids } = await site(t, rules);
    for (const id of [FOREIGN, LOOSE]) assert.deepEqual(await remove('x_ticket', id), REFUSED);
    assert.deepEqual(ids('x_ticket'), [OWN, FOREIGN, LOOSE]);
    assert.deepEqual(await remove('x_ticket', OWN), [204, null, '']);
    assert.deepEqual(ids('x_ticket'), [FOREIGN, LOOSE]);
  });

test('Global scope without Delete: every row stays', async (t) => {
  const { remove, ids } = await site(t, []);
  for (const id of [OWN, FOREIGN, LOOSE]) assert.deepEqual(await remove('x_ticket', id), REFUSED);
  assert.deepEqual(ids('x_ticket'), [OWN, FOREIGN, LOOSE]);
});

test('Self scope: another contact stays', async (t) => {
  const { remove, ids } = await site(t, [{ id: 'self', entity: 'contact', scope: 'self' }]);
  assert.deepEqual(await remove('contact', OTHER_CONTACT), REFUSED);
  assert.deepEqual(ids('contact'), [CONTACT, OTHER_CONTACT]);
});
