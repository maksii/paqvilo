// @test-kind contract: a message that waits for a row of another request reads, authorizes and decides on the rows as they are after the wait, as if it had been sent then.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { DataError } from '../lib/data-error.mjs';
import { batchParts } from './support/batch-parts.mjs';
import { heldRow, waiters } from './support/held-row.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';
import { envelope, valueEl } from './support/soap-requests.mjs';
import { registeredSteps } from './support/registered-steps.mjs';
import { pair, reference } from './support/soap-session.mjs';

const id = (n) => '00400000-0000-4000-8000-' + String(n).padStart(12, '0');
const CRM = 'Microsoft.Dynamics.CRM.';
const admin = { admin: true };
const text = { dataverseType: 'nvarchar' };
const lookup = (...targets) => ({ dataverseType: 'lookup', targets });
const states = (...pairs) => ({
  statecode: { dataverseType: 'state', states: pairs.map(([value, defaultStatus]) => ({ value, defaultStatus })) },
  statuscode: { dataverseType: 'status', statuses: pairs.map(([state, value]) => ({ value, state })) },
});
const table = (logicalName, entitySet, idColumn, fields, relationships = {}) => ({
  logicalName,
  entitySet,
  idColumn,
  nameColumn: 'name',
  userConfigured: true,
  fields: { name: text, ...fields },
  relationships,
});
const ref = (logical, n) => ({ id: id(n), logical_name: logical });

function invented() {
  const state = emptyState();
  const active = states([0, 1], [1, 2]);
  state.mappings.account = table(
    'account',
    'accounts',
    'accountid',
    { telephone1: text, fax: text, ownerid: lookup('systemuser'), originatingleadid: lookup('lead'), ...active },
    { x_kids: { entity: 'x_kid', many: true, from: 'accountid', to: 'x_parentid' } },
  );
  state.mappings.x_kid = table(
    'x_kid',
    'x_kids',
    'x_kidid',
    { x_note: text, x_parentid: lookup('account'), ...active },
    { x_parentid: { entity: 'account', many: false, from: 'x_parentid', to: 'accountid' } },
  );
  state.mappings.lead = table('lead', 'leads', 'leadid', {
    companyname: text,
    x_amount: { dataverseType: 'decimal' },
    ...states([0, 1], [1, 3], [2, 4]),
  });
  state.mappings.quote = table('quote', 'quotes', 'quoteid', states([0, 1], [1, 2], [2, 4], [3, 5]));
  state.mappings.quoteclose = table('quoteclose', 'quotecloses', 'activityid', { quoteid: lookup('quote') });
  state.tables.account = [1, 2].map((n) => ({
    accountid: id(n),
    name: `account ${n}`,
    telephone1: n === 2 ? 'of the subordinate' : null,
    fax: null,
    statecode: 0,
    statuscode: 1,
  }));
  state.tables.x_kid = [5, 6].map((n) => ({
    x_kidid: id(n),
    name: `kid ${n}`,
    x_note: null,
    x_parentid: n === 6 ? ref('account', 2) : null,
    statecode: 0,
    statuscode: 1,
  }));
  state.tables.lead = [
    { leadid: id(10), name: 'lead', companyname: 'Contoso', x_amount: 10, statecode: 0, statuscode: 1 },
  ];
  state.tables.quote = [{ quoteid: id(11), name: 'quote', statecode: 1, statuscode: 2 }];
  state.tables.quoteclose = [];
  const goal = { metricid: lookup('metric'), parentgoalid: lookup('goal') };
  for (const column of ['targetdecimal', 'actualdecimal', 'percentage']) goal[column] = { dataverseType: 'decimal' };
  state.mappings.goal = table('goal', 'goals', 'goalid', goal);
  state.tables.metric = [{ metricid: id(20), name: 'metric', amountdatatype: 1, isamount: false, statecode: 0 }];
  state.tables.rollupfield = [
    {
      rollupfieldid: id(21),
      metricid: id(20),
      sourceentity: 'lead',
      sourceattribute: 'x_amount',
      goalattribute: 'actual',
    },
  ];
  // The child is written first, then its parent.
  state.tables.goal = [22, 23].map((n) => ({
    goalid: id(n),
    name: `goal ${n}`,
    metricid: id(20),
    parentgoalid: n === 23 ? id(22) : null,
    targetdecimal: 100,
  }));
  return state;
}

async function organization(t) {
  let service;
  const { api, store, token } = await signedInDataverse(t, {
    extensions: [...EXTENSIONS, { name: 'x_invented', install: (installed) => void (service = installed) }],
    app: id(90),
    secret: 'PAQ_ROW_WAIT_SECRET',
    state: invented(),
    settings: { tds: { enabled: false } },
  });
  const json = jsonRequests({ api, token });
  const soap = async (name, parameters) => {
    const inner = Object.entries(parameters).map(([key, value]) => pair(key, value));
    const answer = await fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
      },
      body: envelope(
        `<Execute xmlns="${NS.svc}"><request i:type="a:${name}Request"><a:Parameters>${inner.join('')}</a:Parameters>` +
          `<a:RequestId i:nil="true"/><a:RequestName>${name}</a:RequestName></request></Execute>`,
      ),
    });
    return { status: answer.status, text: await answer.text() };
  };
  const user = () => store.tableRows('systemuser').find((row) => row.applicationid)?.systemuserid;
  return { api, service, store, json, soap, user };
}

const WATCHED = ['account', 'x_kid', 'lead', 'quote', 'quoteclose'];
const COLUMNS = [
  'name',
  'telephone1',
  'fax',
  'x_note',
  'x_parentid',
  'ownerid',
  'statecode',
  'statuscode',
  'percentage',
  'actualdecimal',
];
const plain = (value) => value?.id ?? value?.value ?? value ?? null;
const rowsOf = (store) =>
  Object.fromEntries(
    WATCHED.map((logical) => [
      logical,
      store.tableRows(logical).map((row) => Object.fromEntries(COLUMNS.map((column) => [column, plain(row[column])]))),
    ]),
  );
const columnsOf = (store, logical, n, ...columns) => {
  const row = store.tableRows(logical).find((item) => item[store.state.mappings[logical].idColumn] === id(n));
  return row && columns.map((column) => plain(row[column]));
};
const update = (logical, n, values) => (store) => store.updateRecordAsync(logical, id(n), values, admin);
const remove = (logical, n) => (store) => store.removeRecordAsync(logical, id(n), admin);
/** A synchronous plug-in step on the create of `entity`, which runs before the message reaches its other rows. */
const stepOnCreate = (entity) => (store) =>
  store.setPluginPipeline(
    () => undefined,
    (context) => context.entity === entity && context.operation === 'create',
  );

const typed = (logical, idColumn, n) => ({ '@odata.type': `${CRM}${logical}`, [idColumn]: id(n) });
const merge = ({ json }) =>
  json('POST', 'Merge', {
    Target: typed('account', 'accountid', 1),
    Subordinate: typed('account', 'accountid', 2),
    PerformParentingChecks: false,
  });
const qualify = ({ json }) =>
  json('POST', `leads(${id(10)})/${CRM}QualifyLead`, {
    CreateAccount: true,
    CreateContact: false,
    CreateOpportunity: false,
    Status: -1,
  });
const win = ({ json }) =>
  json('POST', 'WinQuote', {
    Status: -1,
    QuoteClose: { ...typed('quoteclose', 'activityid', 70), 'quoteid@odata.bind': `/quotes(${id(11)})` },
  });
const link = (org, method, kid) => {
  const address = `${org.api.origin}/api/data/v9.2/x_kids(${id(kid)})`;
  return method === 'POST'
    ? org.json(method, `accounts(${id(1)})/x_kids/$ref`, { '@odata.id': address })
    : org.json(method, `accounts(${id(2)})/x_kids/$ref?$id=${encodeURIComponent(address)}`);
};
const option = (value) => valueEl('a:OptionSetValue', `<a:Value>${value}</a:Value>`);
const related = (logical, n) =>
  valueEl(
    'a:EntityReferenceCollection',
    `<a:EntityReference><a:Id>${id(n)}</a:Id><a:LogicalName>${logical}</a:LogicalName></a:EntityReference>`,
  );
const relationship = valueEl(
  'a:Relationship',
  '<a:PrimaryEntityRole i:nil="true"/><a:SchemaName>x_kids</a:SchemaName>',
);
const changeset = ({ json }, parts) => json(...batchParts(parts, { changeSet: true }));
const mergeBody = {
  Target: typed('account', 'accountid', 1),
  Subordinate: typed('account', 'accountid', 2),
  PerformParentingChecks: false,
};

// [what, what the holder writes, the message, whether it waits]. The holder's write changes what the message decides.
const MESSAGES = [
  ['Merge, whose target gets a number', update('account', 1, { telephone1: 'of the holder' }), merge],
  ['Merge, whose subordinate loses its number', update('account', 2, { telephone1: null }), merge],
  ['Merge, whose subordinate is closed', update('account', 2, { statecode: 1, statuscode: 2 }), merge],
  ['Merge, whose subordinate is deleted', remove('account', 2), merge],
  ['Merge, whose child row goes to no account', update('x_kid', 6, { x_parentid: null }), merge],
  [
    'Merge in a change set after another write',
    update('account', 1, { telephone1: 'of the holder' }),
    (org) =>
      changeset(org, [
        ['POST', 'x_kids', { name: 'new kid' }],
        ['POST', 'Merge', mergeBody],
      ]),
  ],
  ['QualifyLead of a lead that is closed', update('lead', 10, { statecode: 2, statuscode: 4 }), qualify],
  ['QualifyLead of a lead whose company changes', update('lead', 10, { companyname: 'Fabrikam' }), qualify],
  ['QualifyLead of a deleted lead', remove('lead', 10), qualify],
  ['WinQuote of a quote that is closed', update('quote', 11, { statecode: 3, statuscode: 5 }), win],
  [
    'SetState by PATCH',
    update('account', 1, { statecode: 1, statuscode: 2, fax: 'of the holder' }),
    ({ json }) => json('PATCH', `accounts(${id(1)})`, { statecode: 0, statuscode: 1 }),
  ],
  [
    'SetState by SOAP',
    update('account', 1, { fax: 'of the holder' }),
    ({ soap }) => soap('SetState', { EntityMoniker: reference('account', id(1)), State: option(1), Status: option(2) }),
  ],
  [
    'SetState by SOAP of a deleted row',
    remove('account', 1),
    ({ soap }) => soap('SetState', { EntityMoniker: reference('account', id(1)), State: option(1), Status: option(2) }),
  ],
  [
    'Assign by SOAP',
    update('account', 1, { fax: 'of the holder' }),
    ({ soap, user }) =>
      soap('Assign', { Target: reference('account', id(1)), Assignee: reference('systemuser', user()) }),
  ],
  [
    'Assign by SOAP of a deleted row',
    remove('account', 1),
    ({ soap, user }) =>
      soap('Assign', { Target: reference('account', id(1)), Assignee: reference('systemuser', user()) }),
  ],
  ['a collection $ref', update('x_kid', 5, { x_note: 'of the holder' }), (org) => link(org, 'POST', 5)],
  ['a collection $ref of a deleted row', remove('x_kid', 5), (org) => link(org, 'POST', 5)],
  ['a removed collection $ref', update('x_kid', 6, { x_note: 'of the holder' }), (org) => link(org, 'DELETE', 6)],
  [
    'Associate by SOAP',
    update('x_kid', 5, { x_note: 'of the holder' }),
    ({ soap }) =>
      soap('Associate', {
        Target: reference('account', id(1)),
        Relationship: relationship,
        RelatedEntities: related('x_kid', 5),
      }),
  ],
  [
    'Disassociate by SOAP',
    update('x_kid', 6, { x_note: 'of the holder' }),
    ({ soap }) =>
      soap('Disassociate', {
        Target: reference('account', id(2)),
        Relationship: relationship,
        RelatedEntities: related('x_kid', 6),
      }),
  ],
  [
    'a create that binds the row in a collection',
    update('x_kid', 5, { x_note: 'of the holder' }),
    ({ json }) =>
      json('POST', 'accounts', { accountid: id(3), name: 'new', 'x_kids@odata.bind': [`/x_kids(${id(5)})`] }),
  ],
  [
    'UpdateMultiple',
    update('account', 2, { fax: 'of the holder' }),
    ({ json }) =>
      json('POST', `accounts/${CRM}UpdateMultiple`, {
        Targets: [1, 2].map((n) => ({ ...typed('account', 'accountid', n), telephone1: 'new' })),
      }),
  ],
  [
    'UpdateMultiple with a deleted row',
    remove('account', 2),
    ({ json }) =>
      json('POST', `accounts/${CRM}UpdateMultiple`, {
        Targets: [1, 2].map((n) => ({ ...typed('account', 'accountid', n), telephone1: 'new' })),
      }),
  ],
  [
    'a change set whose second part updates a deleted row',
    remove('account', 1),
    (org) =>
      changeset(org, [
        ['POST', 'x_kids', { x_kidid: id(7), name: 'new kid' }],
        ['PATCH', `accounts(${id(1)})`, { name: 'patched' }],
      ]),
  ],
  [
    'UpsertMultiple with a deleted row',
    remove('account', 2),
    ({ json }) =>
      json('POST', `accounts/${CRM}UpsertMultiple`, {
        Targets: [1, 2].map((n) => ({ ...typed('account', 'accountid', n), telephone1: 'new' })),
      }),
  ],
];

for (const [what, write, send] of MESSAGES)
  test(`${what}: a message that waited answers and writes what it does when it is sent after the holder`, async (t) => {
    const serial = await organization(t);
    await serial.store.transact(() => write(serial.store), { incremental: true });
    const expected = await send(serial);

    const org = await organization(t);
    const { run, release } = await heldRow(org.store, () => write(org.store));
    const waits = waiters(t, org.store);
    const sent = send(org);
    await Promise.race([waits, sent.then(({ text }) => assert.fail(`it did not wait: ${text}`))]);
    release();
    await run;
    const answer = await sent;
    assert.equal(answer.status, expected.status, answer.text);
    assert.deepEqual(rowsOf(org.store), rowsOf(serial.store));
    assert.deepEqual([org.store.isolatedCount, org.store.transactionsQueued], [0, 0]);
  });

test('GrantAccess does not wait for the row, and the share and the write of the holder are kept', async (t) => {
  const org = await organization(t);
  const { run, release } = await heldRow(org.store, () => update('account', 1, { fax: 'of the holder' })(org.store));
  const shares = () =>
    (org.store.state.tables.principalobjectaccess ?? []).filter((row) => plain(row.objectid) === id(1));
  const target = typed('account', 'accountid', 1);
  const Principal = { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() };
  const granted = await org.json('POST', 'GrantAccess', {
    Target: target,
    PrincipalAccess: { Principal, AccessMask: 'ReadAccess' },
  });
  assert.equal(granted.status, 204, granted.text);
  const count = shares().length;
  const revoked = await org.json('POST', 'RevokeAccess', { Target: target, Revokee: Principal });
  assert.equal(revoked.status, 204, revoked.text);
  release();
  await run;
  assert.equal(count, 1);
  assert.equal(shares().filter((row) => row.accessrightsmask > 0).length, 0);
  assert.deepEqual(columnsOf(org.store, 'account', 1, 'fax'), ['of the holder']);
});

test('rights that are lost during the wait refuse a Merge', async (t) => {
  const org = await organization(t);
  const { run, release } = await heldRow(org.store, () => update('account', 1, { fax: 'closed' })(org.store));
  const { principals } = org.service;
  const { authorize } = principals;
  t.mock.method(principals, 'authorize', function (request) {
    if (request.entity === 'account' && request.row?.fax === 'closed')
      throw new DataError('Not yours.', 403, 'Forbidden');
    return authorize.call(this, request);
  });
  const waits = waiters(t, org.store);
  const sent = merge(org);
  await waits;
  release();
  await run;
  assert.equal((await sent).status, 403);
  assert.deepEqual(columnsOf(org.store, 'account', 2, 'statecode'), [0]);
});

// The row is claimed before the first write, so its step has not run when the message waits.
for (const [name, send, holder, expected] of [
  ['QualifyLead', qualify, update('lead', 10, { statecode: 2, statuscode: 4 }), ['account', 2]],
  ['WinQuote', win, update('quote', 11, { statecode: 3, statuscode: 5 }), ['quoteclose', 0]],
])
  test(`${name} with a plug-in step on the row it creates creates none when the wait closed its record`, async (t) => {
    const org = await organization(t);
    stepOnCreate(expected[0])(org.store);
    const { run, release } = await heldRow(org.store, () => holder(org.store));
    const waits = waiters(t, org.store);
    const sent = send(org);
    await waits;
    release();
    await run;
    assert.equal((await sent).status, 400);
    assert.equal(org.store.tableRows(expected[0]).length, expected[1]);
  });

for (const stage of [10, 20, 40])
  test(`Merge with a registered step at stage ${stage} decides on the rows as they are after the wait`, async (t) => {
    const { mappings, tables } = invented();
    const f = await registeredSteps(t, { mappings: { account: mappings.account, x_kid: mappings.x_kid } });
    await f.store.transact(
      async () => {
        for (const row of tables.account) await f.store.createRecordAsync('account', row, admin);
      },
      { incremental: true },
    );
    const registered = await f.step('Merge', 'account', stage);
    assert.ok(registered.status < 300, JSON.stringify(registered));
    f.events();
    const { run, release } = await heldRow(f.store, async () => {
      await update('account', 1, { telephone1: 'of the holder' })(f.store);
      await update('account', 2, { fax: 'of the holder' })(f.store);
    });
    const waits = waiters(t, f.store);
    const sent = f.request('POST', '/Merge', mergeBody);
    await Promise.race([waits, sent.then((answer) => assert.fail(`it did not wait: ${JSON.stringify(answer)}`))]);
    release();
    await run;
    const answer = await sent;
    assert.equal(answer.status, 204, await answer.text?.());
    assert.deepEqual(columnsOf(f.store, 'account', 1, 'telephone1', 'fax'), ['of the holder', 'of the holder']);
    assert.deepEqual(columnsOf(f.store, 'account', 2, 'statecode'), [1]);
    assert.equal(f.events().length, 1, 'the step runs once');
  });

test('a one-to-many link by the store waits for the row that gets the lookup', async (t) => {
  const { store } = await organization(t);
  const { run, release } = await heldRow(store, () => update('x_kid', 5, { x_note: 'of the holder' })(store));
  const waits = waiters(t, store);
  const linked = store.tryPluginCallback(() =>
    store.changeAssociationRecordAsync('account', id(1), 'x_kids', id(5), admin, true),
  );
  await waits;
  release();
  await Promise.all([run, linked]);
  assert.deepEqual(columnsOf(store, 'x_kid', 5, 'x_note', 'x_parentid'), ['of the holder', id(1)]);
});

test('Recalculate with a plug-in step on the goals it writes uses a target that changed during the wait', async (t) => {
  const org = await organization(t);
  const { store } = org;
  let steps = 0;
  store.setPluginPipeline(
    () => void steps++,
    (context) => context.entity === 'goal' && context.operation === 'update',
  );
  const { run, release } = await heldRow(store, async () => {
    await update('goal', 22, { targetdecimal: 40 })(store);
    steps = 0;
  });
  const waits = waiters(t, store);
  const sent = org.json('POST', `goals(${id(22)})/${CRM}Recalculate`, {});
  await Promise.race([waits, sent.then(({ text }) => assert.fail(`it did not wait: ${text}`))]);
  assert.equal(steps, 0, 'no step has run before the wait');
  release();
  await run;
  const answer = await sent;
  assert.ok(answer.status < 300, answer.text);
  assert.deepEqual(columnsOf(store, 'goal', 22, 'actualdecimal', 'percentage'), [20, 50]);
});

test('AddToQueue moves the queue item that the holder moved, after all its waits', async (t) => {
  const org = await organization(t);
  const { store } = org;
  const queue = async (name) => {
    const answer = await org.json('POST', 'queues', { name }, { prefer: 'return=representation' });
    assert.equal(answer.status, 201, answer.text);
    return answer.json.queueid;
  };
  const [first, second] = [await queue('first'), await queue('second')];
  const add = (to) => org.json('POST', `queues(${to})/${CRM}AddToQueue`, { Target: typed('account', 'accountid', 1) });
  const added = await add(first);
  assert.equal(added.status, 200, added.text);
  const { QueueItemId } = added.json;
  const { run, release } = await heldRow(store, () => store.removeRecordAsync('queueitem', QueueItemId, admin));
  const waits = waiters(t, store);
  const sent = add(second);
  await waits;
  release();
  await run;
  const moved = await sent;
  assert.equal(moved.status, 200, moved.text);
  // The item is gone, so the record gets a new one.
  assert.notEqual(moved.json.QueueItemId, QueueItemId);
  assert.deepEqual(
    store.tableRows('queueitem').map((row) => [row.queueitemid, plain(row.queueid)]),
    [[moved.json.QueueItemId, second]],
  );
});

test('a message of the project that writes in a read operation keeps what the holder committed', async (t) => {
  const org = await organization(t);
  const { service, store } = org;
  service.registry.register({
    name: 'x_ReadThenWrite',
    kind: 'action',
    binding: 'unbound',
    handle: async () => {
      store.noteOutsideEffect({ projectCode: true });
      await service.change(() =>
        store.readOperation(async () => {
          assert.equal(store.tableRows('account').length, 2);
          const write = () => update('account', 1, { telephone1: 'handler' })(store);
          await store.transact(write, { nested: true, incremental: true });
        }),
      );
      return { status: 204 };
    },
  });
  const { run, release } = await heldRow(store, async () => {
    await update('account', 1, { fax: 'of the holder' })(store);
    await update('account', 2, { fax: 'of the holder' })(store);
  });
  const waits = waiters(t, store);
  const sent = org.json('POST', 'x_ReadThenWrite', {});
  await waits;
  release();
  await run;
  const answer = await sent;
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual(columnsOf(store, 'account', 1, 'fax', 'telephone1'), ['of the holder', 'handler']);
  assert.deepEqual(columnsOf(store, 'account', 2, 'fax'), ['of the holder']);
});

test('a message of the project runs once: its handler decides itself what it does after a wait', async (t) => {
  const org = await organization(t);
  const { service, store } = org;
  let runs = 0;
  service.registry.register({
    name: 'x_Handler',
    kind: 'action',
    binding: 'unbound',
    handle: async () => {
      store.noteOutsideEffect({ projectCode: true });
      runs++;
      await service.change(() =>
        store.transact(() => update('account', 1, { telephone1: 'handler' })(store), { incremental: true }),
      );
      return { status: 204 };
    },
  });
  const { run, release } = await heldRow(store, () => update('account', 1, { fax: 'of the holder' })(store));
  const waits = waiters(t, store);
  const sent = org.json('POST', 'x_Handler', {});
  await waits;
  release();
  await run;
  assert.equal((await sent).status, 204);
  assert.equal(runs, 1);
  assert.deepEqual(columnsOf(store, 'account', 1, 'fax', 'telephone1'), ['of the holder', 'handler']);
});

/** An operation that reads account 1, creates a row with a step, and then writes what it read. */
function registerCopy(org) {
  const { store } = org,
    seen = [];
  org.service.registry.register({
    name: 'x_CopyFax',
    kind: 'action',
    binding: 'unbound',
    handle: async () => {
      const { fax } = store.tableRows('account')[0];
      seen.push(fax);
      const write = async () => {
        await store.createRecordAsync('x_kid', { x_kidid: id(80), name: 'step' }, admin);
        await update('account', 1, { telephone1: `copy of ${fax}` })(store);
      };
      await org.service.change(() => store.transact(write, { incremental: true }));
      return { status: 204 };
    },
  });
  return seen;
}
for (const [step, status, attempts, phone] of [
  [false, 204, 2, 'copy of of the holder'],
  [true, 409, 1, null],
])
  test(`an operation ${step ? 'whose plug-in step has run is refused' : 'without steps runs again'} when the row it read changed`, async (t) => {
    const org = await organization(t);
    const seen = registerCopy(org);
    if (step) stepOnCreate('x_kid')(org.store);
    const { run, release } = await heldRow(org.store, () => update('account', 1, { fax: 'of the holder' })(org.store));
    const waits = waiters(t, org.store);
    const sent = org.json('POST', 'x_CopyFax', {});
    await waits;
    release();
    await run;
    const answer = await sent;
    assert.equal(answer.status, status, answer.text);
    assert.equal(seen.length, attempts);
    assert.deepEqual(columnsOf(org.store, 'account', 1, 'fax', 'telephone1'), ['of the holder', phone]);
    assert.equal(org.store.tableRows('x_kid').length, step ? 2 : 3);
  });

test('a message that catches the end of its attempt still starts again', async (t) => {
  const { store } = await organization(t);
  const { run, release } = await heldRow(store, () => update('account', 1, { fax: 'of the holder' })(store));
  const waits = waiters(t, store);
  const attempts = [];
  const beside = store.runPluginCallback(() =>
    store.startAgainAfterWait(async (attempt) => {
      attempts.push(attempt);
      const { fax } = store.tableRows('account')[0];
      const write = () => update('account', 1, { telephone1: fax })(store);
      return store.transact(write, { incremental: true }).then(
        () => fax,
        () => 'caught',
      );
    }),
  );
  await waits;
  release();
  await run;
  assert.equal(await beside, 'of the holder');
  assert.deepEqual(attempts, [0, 1]);
});
