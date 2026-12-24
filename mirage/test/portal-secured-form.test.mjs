// @test-kind observation: recorded on the hosted site, basic edit and insert form with secured columns without a masking rule, two runs: what the form answers with and without the column permission of the portal's application user
// A basic form with secured columns, saved with and without the application user's permission. Invented names and loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { basicForm, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const TICKET = rowId('d', 1);
const PROFILE = rowId('e', 1);
const FIELDS = [
  { name: 'x_name', type: 'text', label: 'Name' },
  { name: 'x_note', type: 'text', label: 'Note' },
  { name: 'x_secret', type: 'text', label: 'Secret' },
  { name: 'x_kind', type: 'picklist', label: 'Kind', options: [{ value: 1, label: 'One' }] },
];
const SECURED = { columnMetadata: { isSecured: true } };

/** The site, with its application user in a column security profile (`member`) or in none, and without other rights. */
async function site(t, member) {
  const portal = await ticketSite(t, {
    liquid: '{% assign form = request.params.form %}{% entityform name: form %}',
    files: { 'new.basicform.yml': basicForm('new', 'insert'), 'edit.basicform.yml': basicForm('edit', 'edit') },
    schemas: {
      new: { entity: 'x_ticket', mode: 100000000, fields: FIELDS },
      edit: { entity: 'x_ticket', mode: 100000001, fields: FIELDS },
    },
    mutate: ({ mappings, tables }) => {
      const { fields } = mappings.x_ticket;
      mappings.x_ticket.dataverseMetadata = { labels: { DisplayName: { 1033: 'Contoso ticket' } } };
      fields.x_note = { dataverseType: 'nvarchar' };
      fields.x_secret = { dataverseType: 'nvarchar', label: 'Contoso secret', ...SECURED };
      fields.x_kind = { dataverseType: 'picklist', label: 'Contoso kind', ...SECURED };
      Object.assign(tables.x_ticket[0], { x_note: 'Kept', x_secret: 'Stored', x_kind: 1 });
    },
  });
  await portal.api('/_api/x_customers?$select=x_name');
  const { store } = portal.app;
  let application;
  await store.transact(() => {
    const { tables } = store.state;
    application = tables.systemuser.find((user) => String(user.fullname).startsWith('# Portals'));
    // The local application user holds System Administrator, which has every column permission.
    tables.systemuserroles = tables.systemuserroles.filter(
      (row) => !JSON.stringify(row).includes(application.systemuserid),
    );
    tables.fieldsecurityprofile = [{ fieldsecurityprofileid: PROFILE, name: 'Contoso portal' }];
    tables.systemuserprofiles = member
      ? [
          {
            systemuserprofileid: rowId('e', 2),
            systemuserid: { id: application.systemuserid },
            fieldsecurityprofileid: { id: PROFILE },
          },
        ]
      : [];
    tables.fieldpermission = ['x_secret', 'x_kind'].map((attributelogicalname, n) => ({
      fieldpermissionid: rowId('e', 3 + n),
      fieldsecurityprofileid: { id: PROFILE },
      entityname: 'x_ticket',
      attributelogicalname,
      canread: 4,
      cancreate: 4,
      canupdate: 4,
      canreadunmasked: 0,
    }));
  });
  const edit = { route: `/?form=edit&id=${TICKET}` };
  const update = (values) => portal.submit('edit', 'UpdateButton', values, edit);
  const insert = (values) => portal.submit('new', 'InsertButton', values, { route: '/?form=new' });
  const findings = async () => {
    const response = await fetch(`${portal.app.url}/_sim/api/diagnostics`);
    return (await response.json()).diagnostics.filter(({ code }) => code === 'FORM_SECURED_COLUMN_REFUSED');
  };
  const stored = () => portal.rows('x_ticket').find((row) => row.x_ticketid === TICKET);
  return { ...portal, application, edit, update, insert, findings, stored };
}

const input = (html, name) => html.match(new RegExp(`<input[^>]*id="${name}"[^>]*>`))[0];
const panel = (html) =>
  html.match(
    /id="MessagePanel"[\s\S]*?id="MessageLabel"[^>]*>((?:<span[^>]*><\/span>|(?!<\/span>)[\s\S])*)<\/span>/,
  )?.[1];
const refusal = (user, operation, column) =>
  `Caller user with Id ${user.systemuserid} does not have ${operation} permissions to a ${column} secured field on entity Contoso ticket. The requested operation could not be completed.`;
const SELECTED = /<option(?=[^>]*selected)(?=[^>]*value="1")[^>]*>/;
const SERVED = { x_name: 'Ticket 1', x_note: 'Kept', x_secret: '', x_kind: '' };

test('with the permission a form shows the secured columns and saves them', async (t) => {
  const portal = await site(t, true);
  const html = await portal.page(portal.edit.route);
  assert.match(input(html, 'x_secret'), /value="Stored"/);
  assert.match(html, SELECTED);
  const edited = await portal.update({ ...SERVED, x_secret: 'Typed', x_kind: '1' });
  assert.equal(panel(edited.html), 'Saved');
  assert.equal(portal.stored().x_secret, 'Typed');
  const added = await portal.insert({ ...SERVED, x_name: 'Added' });
  assert.equal(panel(added.html), 'Saved');
  assert.ok(portal.ticket('Added'));
  assert.deepEqual(await portal.findings(), []);
});

test('without the permission the inputs are empty, and a save of another column keeps the secured ones', async (t) => {
  const portal = await site(t, false);
  const html = await portal.page(portal.edit.route);
  assert.doesNotMatch(input(html, 'x_secret'), /value="[^"]|disabled|readonly/);
  assert.doesNotMatch(html, SELECTED);
  assert.equal(panel(html), undefined);
  const saved = await portal.update({ ...SERVED, x_note: 'Changed' });
  assert.equal(panel(saved.html), 'Saved');
  const { x_note, x_secret, x_kind } = portal.stored();
  assert.deepEqual([x_note, x_secret, x_kind], ['Changed', 'Stored', 1]);
  assert.deepEqual(await portal.findings(), []);
});

test('without the permission a typed secured value refuses the whole save and stays in the form', async (t) => {
  const portal = await site(t, false);
  const refused = await portal.update({ ...SERVED, x_note: 'Changed', x_secret: 'Typed' });
  assert.equal(refused.status, 200);
  assert.ok(panel(refused.html).includes(refusal(portal.application, 'update', 'Contoso secret')), panel(refused.html));
  assert.match(input(refused.html, 'x_secret'), /value="Typed"/);
  assert.match(input(refused.html, 'x_note'), /value="Changed"/);
  const { x_note, x_secret } = portal.stored();
  assert.deepEqual([x_note, x_secret], ['Kept', 'Stored']);
});

test('without the permission an insert is refused, also with the secured columns left empty', async (t) => {
  const portal = await site(t, false);
  for (const x_secret of ['', 'Typed', '']) {
    const refused = await portal.insert({ ...SERVED, x_name: 'Added', x_secret });
    assert.equal(refused.status, 200);
    assert.ok(
      panel(refused.html).includes(refusal(portal.application, 'create', 'Contoso secret')),
      panel(refused.html),
    );
  }
  assert.equal(portal.ticket('Added'), undefined);
  // One finding for the form and the column, without the value that was typed.
  const findings = await portal.findings();
  assert.deepEqual(
    findings.map(({ form, table, column, count }) => [form, table, column, count]),
    [['new', 'x_ticket', 'x_secret', 3]],
  );
  assert.match(findings[0].message, /is a member of no column security profile that allows create on it/);
  assert.doesNotMatch(findings[0].message, /Typed/);
});
