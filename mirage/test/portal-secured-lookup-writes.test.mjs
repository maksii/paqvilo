// @test-kind security: every way a portal writes a lookup asks the visitor's mapped user for the column permission (enhanced authorization), and a standard site writes as its application user; which permission each way needs follows the recorded Dataverse rule and is not recorded for a portal
// Writes of a secured lookup and of a secured column through a portal: forms, subgrid actions and the portal Web API.
// Invented names and loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { basicForm, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const ROLE = '77777777-7777-4777-8777-777777777701';
const SITE = '77777777-7777-4777-8777-777777777777';
const [CUSTOMER, OTHER, TICKET, NEW] = [rowId('a', 1), rowId('a', 2), rowId('d', 1), rowId('d', 9)];
const FIELDS = [
  { name: 'x_name', type: 'text', label: 'Name' },
  { name: 'x_customerref', type: 'lookup', dataverseType: 'lookup', label: 'Customer', targets: ['x_customer'] },
];
const SECURED = { columnMetadata: { isSecured: true } };

async function site(t, state) {
  const portal = await ticketSite(t, {
    liquid: '{% assign form = request.params.form %}{% entityform name: form %}',
    files: {
      'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\nadx_enhancedauthorization: ${state}`,
      'webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member`,
      'new.basicform.yml': basicForm('new', 'insert'),
      'edit.basicform.yml': basicForm('edit', 'edit'),
    },
    schemas: {
      new: { entity: 'x_ticket', mode: 100000000, fields: FIELDS },
      edit: { entity: 'x_ticket', mode: 100000001, fields: FIELDS },
    },
    mutate: ({ mappings }) => {
      Object.assign(mappings.x_ticket.fields.x_customerref, SECURED);
      Object.assign(mappings.x_ticket.fields.x_second, SECURED);
    },
  });
  // The first request maps the visitor to its Dataverse user.
  await portal.api('/_api/x_customers?$select=x_name');
  const initial = structuredClone(portal.app.store.state.tables);
  const reset = () =>
    portal.app.store.transact(() => {
      const { tables } = portal.app.store.state;
      for (const table of ['x_customer', 'x_ticket', 'x_customer_x_tag'])
        tables[table] = structuredClone(initial[table]);
    });
  // The column permissions of the mapped user, on the lookup and the number.
  const grant = (cancreate, canupdate) =>
    portal.app.store.transact(() => {
      const { tables } = portal.app.store.state;
      const user = tables.systemuser.find((row) => row.systemmanagedusertype === 1);
      const profile = { id: rowId('e', 1) };
      tables.fieldsecurityprofile = [{ fieldsecurityprofileid: profile.id, name: 'Invented' }];
      tables.systemuserprofiles = [
        {
          systemuserprofileid: rowId('e', 2),
          systemuserid: { id: user.systemuserid },
          fieldsecurityprofileid: profile,
        },
      ];
      tables.fieldpermission = ['x_customerref', 'x_second'].map((attributelogicalname, n) => ({
        fieldpermissionid: rowId('e', 3 + n),
        fieldsecurityprofileid: profile,
        entityname: 'x_ticket',
        attributelogicalname,
        canread: 4,
        cancreate,
        canupdate,
        canreadunmasked: 0,
      }));
    });
  return { ...portal, reset, grant };
}

const posted = (id) => ({ x_customerref: id, x_customerref_name: 'Contoso', x_customerref_entityname: 'x_customer' });
const relate = (action, id) => (portal) =>
  portal.api(`/_services/${action}/${SITE}`, 'POST', {
    Target: { LogicalName: 'x_customer', Id: id },
    Relationship: { SchemaName: 'x_customer_tickets' },
    RelatedEntities: [{ LogicalName: 'x_ticket', Id: TICKET }],
  });
const api = (method, route, body) => (portal) => portal.api(`/_api/${route}`, method, body);
const reference = (route) => (portal) => ({ '@odata.id': `${portal.app.url}/_api/${route}` });
const refer = (method, route, to) => (portal) => portal.api(`/_api/${route}`, method, reference(to)(portal));
const bind = { 'x_customerref@odata.bind': `/x_customers(${OTHER})` };
const child = { x_ticketid: NEW, x_name: 'New' };

// Each way with the permission it needs, the ticket and the parent it leaves, and the status of its refusal (403):
// [send, needed, ticket (id, or the name of a new one), parent, refusal].
const WAYS = {
  'an edit form': [
    (portal) =>
      portal.submit(
        'edit',
        'UpdateButton',
        { x_name: 'Saved', ...posted(OTHER) },
        { route: `/?form=edit&id=${TICKET}` },
      ),
    'update',
    TICKET,
    OTHER,
    200,
  ],
  'a new form': [
    (portal) => portal.submit('new', 'InsertButton', { x_name: 'Added', ...posted(OTHER) }, { route: '/?form=new' }),
    'create',
    'Added',
    OTHER,
    200,
  ],
  'a new form that a subgrid opened': [
    (portal) =>
      portal.submit(
        'new',
        'InsertButton',
        { x_name: 'Added' },
        { route: `/?form=new&refentity=x_customer&refid=${OTHER}&refrel=x_customer_tickets` },
      ),
    'create',
    'Added',
    OTHER,
    200,
  ],
  'the Associate action of a subgrid': [relate('entity-lookup-associate', OTHER), 'update', TICKET, OTHER],
  'the Disassociate action of a subgrid': [relate('entity-grid-disassociate', CUSTOMER), 'update', TICKET, null],
  'PATCH with a bind': [api('PATCH', `x_tickets(${TICKET})`, bind), 'update', TICKET, OTHER],
  'PUT of the reference': [
    refer('PUT', `x_tickets(${TICKET})/x_customerref/$ref`, `x_customers(${OTHER})`),
    'update',
    TICKET,
    OTHER,
  ],
  'DELETE of the reference': [api('DELETE', `x_tickets(${TICKET})/x_customerref/$ref`), 'update', TICKET, null],
  'POST to the collection': [
    refer('POST', `x_customers(${OTHER})/x_customer_tickets/$ref`, `x_tickets(${TICKET})`),
    'update',
    TICKET,
    OTHER,
  ],
  'DELETE from the collection': [
    api('DELETE', `x_customers(${CUSTOMER})/x_customer_tickets(${TICKET})/$ref`),
    'update',
    TICKET,
    null,
  ],
  'POST of a row with a bind': [api('POST', 'x_tickets', { ...child, ...bind }), 'create', NEW, OTHER],
  'POST of a related row': [api('POST', `x_customers(${OTHER})/x_customer_tickets`, child), 'update', NEW, OTHER],
  'POST of a parent with a new child': [
    api('POST', 'x_customers', { x_customerid: rowId('a', 9), x_name: 'New', x_customer_tickets: [child] }),
    'update',
    NEW,
    rowId('a', 9),
    404,
  ],
  'POST of a child with a new parent': [
    api('POST', 'x_tickets', { ...child, x_customerref: { x_customerid: rowId('a', 9), x_name: 'New' } }),
    'update',
    NEW,
    rowId('a', 9),
    404,
  ],
  'POST of a parent that binds a stored child': [
    api('POST', 'x_customers', {
      x_customerid: rowId('a', 9),
      x_name: 'New',
      'x_customer_tickets@odata.bind': [`/x_tickets(${TICKET})`],
    }),
    'update',
    TICKET,
    rowId('a', 9),
  ],
};

const RIGHTS = { none: [0, 0], create: [4, 0], update: [0, 4], both: [4, 4] };
/** What a way answered and left: the status, the ticket and its parent. */
async function run(portal, [send, , id]) {
  await portal.reset();
  const answer = await send(portal);
  const row = portal.rows('x_ticket').find((item) => item.x_ticketid === id || item.x_name === id);
  return {
    ...answer,
    row,
    parent: row?.x_customerref?.id ?? row?.x_customerref ?? null,
    customers: portal.rows('x_customer').length,
  };
}
function assertWritten(result, parent, label) {
  assert.ok(result.status < 300, `${label}: ${result.status} ${result.text ?? ''}`);
  assert.equal(result.parent, parent, label);
}
function assertKept(result, way, label) {
  const [, , id, , status = 403] = way;
  assert.equal(result.status, status, `${label}: ${result.text ?? ''}`);
  assert.equal(result.parent, id === TICKET ? CUSTOMER : null, label);
  assert.equal(result.row === undefined, id !== TICKET, `${label}: no new row stays`);
  assert.equal(result.customers, 2, `${label}: no new parent stays`);
}

test('with enhanced authorization every way needs the permission of the mapped user', async (t) => {
  const portal = await site(t, 3);
  for (const [name, rights] of Object.entries(RIGHTS)) {
    await portal.grant(...rights);
    for (const [what, way] of Object.entries(WAYS)) {
      const [, needed, , parent] = way;
      const label = `${what}, permission ${name}`;
      const result = await run(portal, way);
      if (name === needed || name === 'both') assertWritten(result, parent, label);
      else assertKept(result, way, label);
    }
  }
});

test('a PATCH with a bind to null changes nothing for any visitor, as recorded on a standard site', async (t) => {
  const send = api('PATCH', `x_tickets(${TICKET})`, { 'x_customerref@odata.bind': null });
  for (const state of [0, 3]) {
    const portal = await site(t, state);
    for (const [name, rights] of Object.entries(state ? RIGHTS : { none: null })) {
      if (rights) await portal.grant(...rights);
      const result = await run(portal, [send, '', TICKET]);
      assertKept(result, ['', '', TICKET, CUSTOMER, 500], `permission ${name}, model ${state}`);
      assert.match(result.text, /9004010A/);
    }
  }
});

test('a secured column of a related row needs its create permission', async (t) => {
  const portal = await site(t, 3);
  const create = (levels) => {
    const ticket = { ...child, x_second: 5 };
    const customer = { x_customerid: rowId('a', 9), x_name: 'New', x_customer_tickets: [ticket] };
    return levels === 1
      ? api('POST', 'x_customers', customer)
      : api('POST', `x_customers(${OTHER})/x_customer_tickets`, ticket);
  };
  for (const levels of [0, 1]) {
    await portal.grant(0, 4);
    assertKept(await run(portal, [create(levels), '', NEW]), ['', '', NEW], `${levels} levels`);
    await portal.grant(4, 4);
    const written = await run(portal, [create(levels), '', NEW]);
    assert.equal(written.status, 204, written.text);
    assert.equal(written.row.x_second, 5);
  }
});

test('a request that shapes the link in another way writes nothing', async (t) => {
  const portal = await site(t, 3);
  const link = { id: OTHER, logical_name: 'x_customer' };
  const shapes = {
    'a stored reference in a create': api('POST', 'x_tickets', { ...child, x_customerref: link }),
    'a stored reference in an update': api('PATCH', `x_tickets(${TICKET})`, { x_customerref: link }),
    'a nested parent in an update': api('PATCH', `x_tickets(${TICKET})`, { x_customerref: { x_name: 'New' } }),
    'a value of the lookup': api('PATCH', `x_tickets(${TICKET})`, { _x_customerref_value: OTHER }),
    'nested children in an update': api('PATCH', `x_customers(${OTHER})`, { x_customer_tickets: [child] }),
    'a collection bind in an update': api('PATCH', `x_customers(${OTHER})`, {
      'x_customer_tickets@odata.bind': [`/x_tickets(${TICKET})`],
    }),
  };
  await portal.grant(0, 0);
  for (const [what, send] of Object.entries(shapes)) {
    const result = await run(portal, [send, '', TICKET]);
    assert.ok(result.status >= 400, `${what}: ${result.status}`);
    assert.equal(result.parent, CUSTOMER, what);
    assert.deepEqual([portal.rows('x_ticket').length, result.customers], [2, 2], what);
  }
});

test('a standard site writes as its application user, whatever the column security of the visitor', async (t) => {
  const portal = await site(t, 0);
  for (const [what, way] of Object.entries(WAYS)) assertWritten(await run(portal, way), way[3], what);
});

// @test-kind unproven: Power Pages column permissions have no recording; this pins which of the local ways ask them
test('a column permission of the site refuses the Web API requests that name the lookup of the row', async (t) => {
  const portal = await site(t, 0);
  portal.app.portal.records.push(
    {
      kind: 'columnpermissionprofile',
      id: 'tickets',
      adx_tablename: 'x_ticket',
      adx_columnpermissionprofile_webrole: [ROLE],
      adx_allcolumnpermissions: [746610000, 746610001, 746610002],
    },
    {
      kind: 'columnpermission',
      id: 'customer',
      adx_columnpermissionprofileid: 'tickets',
      adx_columnname: 'x_customerref',
      adx_permissions: [746610001],
    },
  );
  const named = [
    'PATCH with a bind',
    'PUT of the reference',
    'DELETE of the reference',
    'POST of a row with a bind',
    'POST of a child with a new parent',
  ];
  for (const [what, way] of Object.entries(WAYS)) {
    const result = await run(portal, way);
    if (named.includes(what)) assertKept(result, way.slice(0, 4), what);
    else assertWritten(result, way[3], what);
  }
});

// @test-kind unproven: the rule recorded for a Dataverse caller; a step under enhanced authorization is not recorded
test('a lookup that a step adds to a portal write needs the permission of the mapped user', async (t) => {
  for (const state of [0, 3]) {
    const portal = await site(t, state);
    portal.app.store.setPluginPipeline(({ stage, entity, operation, target }) => {
      if (entity === 'x_ticket' && stage === 20 && operation !== 'delete')
        target.x_customerref = { id: OTHER, logical_name: 'x_customer' };
    });
    for (const [name, rights] of Object.entries(state ? RIGHTS : { none: null })) {
      if (rights) await portal.grant(...rights);
      for (const [needed, send, id] of [
        ['update', api('PATCH', `x_tickets(${TICKET})`, { x_name: 'Saved' }), TICKET],
        ['create', api('POST', 'x_tickets', child), NEW],
      ]) {
        const result = await run(portal, [send, needed, id]);
        const label = `${needed}, permission ${name}, model ${state}`;
        if (!state || name === needed || name === 'both') assertWritten(result, OTHER, label);
        else assertKept(result, ['', '', id], label);
      }
    }
  }
});
