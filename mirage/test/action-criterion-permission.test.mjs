// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the query of a button's criterion is not limited by the visitor's table permission, on a form and in a list whose table the visitor reaches through a Contact permission
import test from 'node:test';
import assert from 'node:assert/strict';
import { askCriteriaOfRefusedForm } from '../lib/native-form-actions.mjs';
import { CONTACT, OTHER_CONTACT, basicForm, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const TEXT = { dataverseType: 'nvarchar', maxLength: 100 };
const MEMBER = rowId('e', 1);
const FORM = 'EditTicket';
const OWN = rowId('d', 1);
const FOREIGN = rowId('d', 2);
const named = (pattern, column = 'x_name') =>
  `<filter type="and"><condition attribute="${column}" operator="like" value="${pattern}" /></filter>`;
const fetchOf = (body) => `<fetch mapping="logical" version="1.0"><entity name="x_ticket">${body}</entity></fetch>`;
const customer = (name) =>
  `<link-entity name="x_customer" from="x_customerid" to="x_customerref" link-type="inner">${named(name)}</link-entity>`;

/**
 * An edit form and a list of x_ticket with Delete and Deactivate under one criterion. The visitor reaches the ticket of
 * the own contact and holds no permission on x_customer.
 */
async function criterionSite(t, criterion, { enhanced = false, secured = false } = {}) {
  const action = (Type) => ({ Type, FilterCriteria: criterion });
  const form = { Actions: [{ Type: 'SubmitAction' }, action('DeleteAction'), action('DeactivateAction')] };
  const list = { ItemActions: [action('CrmEntityFormView-DeleteAction'), action('DeactivateAction')] };
  const site = await ticketSite(t, {
    liquid: `{% if request.params.list %}{% include 'entity_list' key: 'Tickets' %}{% else %}{% entityform name: '${FORM}' %}{% endif %}`,
    files: {
      [`${FORM}.basicform.yml`]: basicForm(FORM, 'edit', `adx_settings: |-\n  ${JSON.stringify(form)}`),
      'website.yml': `adx_websiteid: site\nadx_name: Contoso\nadx_enhancedauthorization: ${enhanced ? 3 : 0}`,
      'webrole.yml': `- adx_webroleid: ${MEMBER}\n  adx_name: Member`,
      'Tickets.list.yml': [
        `adx_entitylistid: ${rowId('f', 1)}`,
        'adx_name: Tickets',
        'adx_entityname: x_ticket',
        `adx_settings: |-\n  ${JSON.stringify(list)}`,
      ].join('\n'),
    },
    schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields: [{ name: 'x_name', label: 'Name' }] } },
    mutate: (initial) => {
      initial.simulator.permissionSource = 'configured';
      initial.simulator.contactRoles = [{ contactId: CONTACT, roleId: MEMBER }];
      Object.assign(initial.mappings.x_ticket.fields, {
        statecode: { dataverseType: 'state', states: [0, 1].map((value) => ({ value, defaultStatus: value + 1 })) },
        statuscode: { dataverseType: 'status', statuses: [0, 1].map((state) => ({ value: state + 1, state })) },
      });
      initial.tables.x_ticket.forEach((row, index) =>
        Object.assign(row, {
          statecode: 0,
          statuscode: 1,
          x_party: { id: [CONTACT, OTHER_CONTACT][index], logical_name: 'contact' },
        }),
      );
      initial.permissions = initial.permissions.filter(({ entity }) => entity !== 'x_customer');
      Object.assign(
        initial.permissions.find(({ entity }) => entity === 'x_ticket'),
        { scope: 'contact', field: 'x_party' },
      );
      if (secured) {
        initial.mappings.x_ticket.fields.x_secret = { ...TEXT, columnMetadata: { isSecured: true } };
        for (const row of initial.tables.x_ticket) row.x_secret = 'Alpha';
        // Enhanced authorization does not take a Contact scope that names a column only.
        initial.permissions.find(({ entity }) => entity === 'x_ticket').scope = 'global';
      }
    },
  });
  const queries = [];
  site.app.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage === 10 && query?.query) queries.push(query.query.replaceAll(/>\s+</g, '><'));
    },
    ({ entity, operation }) => entity === 'x_ticket' && operation === 'retrievemultiple',
  );
  const openForm = (id) => site.page(`/?id=${id}`);
  const grid = async () => {
    const encoded = /data-view-layouts="([^"]+)"/.exec(await site.page('/?list=1'))[1];
    const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    queries.length = 0;
    const { status, text, json } = await site.api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: layout.SortExpression,
      page: 1,
      pageSize: 10,
    });
    return { status, text, json, actions: layout.Configuration.ItemActionLinks };
  };
  return { ...site, queries, openForm, grid };
}
/** `Enabled` of the Delete and the Deactivate link in the settings of the form. */
const enabled = (html) =>
  [
    ...html.matchAll(/&quot;(?:Delete|Deactivate)ActionLink&quot;:\{&quot;Type&quot;:\d+,&quot;Enabled&quot;:(\w+)/g),
  ].map(([, value]) => value === 'true');
const criterionQueries = (queries, text) => queries.filter((query) => query.includes(text));

test('the form asks the criterion without the contact filter of the permission', async (t) => {
  const { openForm, queries } = await criterionSite(t, fetchOf(named('Ticket%')));
  assert.deepEqual(enabled(await openForm(OWN)), [true, true]);
  assert.deepEqual(criterionQueries(queries, 'Ticket%'), [
    `<fetch mapping="logical" version="1.0"><entity name="x_ticket"><no-attrs />${named('Ticket%')}` +
      `<filter type="and"><condition attribute="x_ticketid" operator="eq" value="${OWN}" /></filter></entity></fetch>`,
  ]);
});

test('the list asks the criterion only for the rows in reach, without the contact filter', async (t) => {
  const { grid, queries } = await criterionSite(t, fetchOf(named('Ticket%')));
  const { json } = await grid();
  assert.deepEqual(
    json.Records.map(({ Id }) => Id),
    [OWN],
  );
  const asked = criterionQueries(queries, 'Ticket%');
  assert.ok(asked.length > 0);
  for (const query of asked) assert.doesNotMatch(query, new RegExp(`${FOREIGN}|${CONTACT}|distinct`));
  assert.equal(
    queries.some((query) => query.includes(CONTACT) && !query.includes('Ticket%')),
    true,
    'the rows query holds the contact filter',
  );
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, one run and read again in two on a table under a Contact permission: DisabledItemActionLinks always holds an entry with the signed-in contact and the criterion of Deactivate
test('the disabled actions of a list always name the signed-in contact for Deactivate', async (t) => {
  for (const [pattern, rows] of [
    ['Ticket%', []],
    ['Other%', [OWN]],
  ]) {
    const { grid } = await criterionSite(t, fetchOf(named(pattern)));
    const { json, actions } = await grid();
    // Delete and Deactivate have the same criterion and an id of their own each.
    const [remove, deactivate] = [4, 17].map((type) => actions.find(({ Type }) => Type === type).FilterCriteriaId);
    assert.notEqual(remove, deactivate);
    const entry = (EntityId, LinkUniqueId) => ({ EntityId, LinkUniqueId });
    assert.deepEqual(
      json.DisabledItemActionLinks,
      [...rows.flatMap((id) => [entry(id, remove), entry(id, deactivate)]), entry(CONTACT, deactivate)],
      pattern,
    );
  }
});

// @test-kind security: the criterion reads rows that the visitor may not read, so only its answer, a button shown or hidden, may leave the server
test('a criterion over rows out of reach shows no row, no value and no id of them', async (t) => {
  for (const [name, shown] of [
    ['Contoso', true],
    ['Fabrikam', false],
  ]) {
    const { app, api, openForm, grid } = await criterionSite(t, fetchOf(customer(name)));
    const customers = rowId('a', 1).slice(0, 8);
    // The joined table is closed to the visitor.
    assert.equal((await api('/_api/x_customers')).status, 403);

    const html = await openForm(OWN);
    assert.deepEqual(enabled(html), [shown, shown], name);
    // The criterion itself is the author's text; nothing else of the joined rows is in the page.
    assert.equal(html.split(name).length - 1, 2, 'only in the criterion of the two actions');
    assert.equal(html.includes(name === 'Contoso' ? 'Fabrikam' : 'Contoso'), false);
    assert.equal(html.includes(customers), false);

    const { status, text, json } = await grid();
    assert.equal(status, 200);
    assert.deepEqual(
      json.Records.map(({ Id }) => Id),
      [OWN],
    );
    assert.doesNotMatch(text, new RegExp(`${FOREIGN}|Ticket 2|Contoso|Fabrikam`));
    assert.equal(json.DisabledItemActionLinks.filter(({ EntityId }) => EntityId === OWN).length, shown ? 0 : 2);
    assert.equal(
      json.DisabledItemActionLinks.every(({ EntityId }) => [OWN, CONTACT].includes(EntityId)),
      true,
    );

    // The row out of reach: no form, no button, no value of it.
    const foreign = await openForm(FOREIGN);
    assert.deepEqual(enabled(foreign), []);
    assert.doesNotMatch(foreign, /Ticket 2|delete-link|deactivate-link/);
    assert.equal(app.store.tableRows('x_ticket').length, 2);
  }
});

// @test-kind security+unproven: a criterion on a secured column is not recorded; a column that column security hides from the visitor matches no row in Mirage, so the buttons tell nothing about its value
test('a criterion on a column that the visitor may not read answers the same whether it fits the value or not', async (t) => {
  const answers = [];
  // Ticket% on the name is the control: the same site offers the buttons for a column that the visitor reads.
  for (const [pattern, column, shown] of [
    ['Ticket%', 'x_name', true],
    ['Alpha', 'x_secret', false],
    ['Zulu', 'x_secret', false],
  ]) {
    const criterion = fetchOf(named(pattern, column));
    // Column security limits a portal read under enhanced authorization.
    const { api, openForm, grid } = await criterionSite(t, criterion, { enhanced: true, secured: true });
    const read = await api(`/_api/x_tickets(${OWN})?$select=x_secret`);
    assert.deepEqual([read.status, read.json.x_secret], [200, null], 'the visitor reads the row, not the column');
    const html = await openForm(OWN);
    assert.deepEqual(enabled(html), [shown, shown], pattern);
    // The value stands only where the author wrote it, in the criterion.
    assert.equal(html.includes('Alpha'), pattern === 'Alpha');
    const { text, json } = await grid();
    assert.doesNotMatch(text, /Alpha|x_secret/);
    if (column === 'x_secret')
      answers.push([enabled(html), json.DisabledItemActionLinks.map(({ EntityId }) => EntityId)]);
  }
  assert.deepEqual(answers[0], answers[1]);
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the query of the criterion goes out for a row that the visitor may not read, without the filter of the permission, and the form is not drawn
test('a form refused for a row out of reach still asks its criterion and shows nothing of the answer', async (t) => {
  for (const criterion of [
    named('Ticket%'),
    named('Other%'),
    '<filter type="and"><condition attribute="x_absent" operator="eq" value="1" /></filter>',
  ]) {
    const { app, openForm, queries } = await criterionSite(t, fetchOf(criterion));
    const html = await openForm(FOREIGN);
    assert.match(html, /You don't have the appropriate permissions\./, criterion);
    assert.deepEqual(enabled(html), [], criterion);
    assert.doesNotMatch(html, /Ticket 2|Ticket%|Other%|x_absent|delete-link|deactivate-link/);
    // One query for both actions.
    assert.deepEqual(
      queries.filter((query) => query.includes('<no-attrs')),
      [
        `<fetch mapping="logical" version="1.0"><entity name="x_ticket"><no-attrs />${criterion}` +
          `<filter type="and"><condition attribute="x_ticketid" operator="eq" value="${FOREIGN}" /></filter></entity></fetch>`,
      ],
    );
    assert.equal(app.store.tableRows('x_ticket').length, 2);
  }
});

// @test-kind security+unproven: the query for a refused form is recorded for a signed-in contact under a Contact permission, Delete and Deactivate; Mirage sends it in no other case
test('a refused form asks no criterion for a case that was not recorded', async () => {
  const askedWith = async ({ identity = { contactId: CONTACT }, held = {}, type = 'DeleteAction' }) => {
    const asked = [];
    await askCriteriaOfRefusedForm([{ Type: type, FilterCriteria: fetchOf(named('Ticket%')) }], {
      entity: 'x_ticket',
      idColumn: 'x_ticketid',
      recordId: FOREIGN,
      identity,
      context: {},
      readProvider: { fetchXml: (xml) => (asked.push(xml), { entities: [] }) },
      grants: (operation) => [{ scope: held[operation] ?? 'contact' }],
    });
    return asked.length;
  };
  assert.equal(await askedWith({}), 1);
  assert.equal(await askedWith({ type: 'DeactivateAction' }), 1);
  assert.equal(await askedWith({ type: 'ActivateAction' }), 0);
  assert.equal(await askedWith({ identity: {} }), 0);
  assert.equal(await askedWith({ held: { read: 'account' } }), 0);
  assert.equal(await askedWith({ held: { delete: 'global' } }), 0);
});
