// @test-kind contract: Paqvilo's Web API write semantics (validation, relationship writes, cascades, keys) as designed runtime behaviour, not a native capture
// Web API write semantics: representations validated before writing, relationship
// writes through the update pipeline, delete cascades, numeric bounds and choice values.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/account/enabled': 'true',
  'Webapi/account/fields':
    'name,revenue,employees,industrycode,statecode,statuscode,contact_customer_accounts,account_tags',
  'Webapi/contact/enabled': 'true',
  'Webapi/contact/fields': 'fullname,parentcustomerid',
  'Webapi/tag/enabled': 'true',
  'Webapi/tag/fields': 'name',
  'Webapi/error/innererror': 'true',
};
const settingsYaml = (settings) =>
  Object.entries(settings)
    .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${String(value).replace(/'/g, "''")}'`)
    .join('\n');

function fixture({ cascadeDelete } = {}) {
  const cascade = cascadeDelete ? { cascade: { delete: cascadeDelete } } : {};
  return {
    mappings: {
      account: {
        entitySet: 'accounts',
        idColumn: 'accountid',
        nameColumn: 'name',
        stateStatusDefaults: { 0: 1, 1: 2 },
        fields: {
          name: { dataverseType: 'nvarchar' },
          revenue: { dataverseType: 'money', precision: 2, minValue: 0, maxValue: 1000000 },
          employees: { dataverseType: 'int', minValue: 0, maxValue: 500 },
          industrycode: {
            dataverseType: 'picklist',
            options: [
              { value: 1, label: 'Accounting' },
              { value: 2, label: 'Agriculture' },
            ],
          },
          statecode: {
            dataverseType: 'state',
            options: [
              { value: 0, label: 'Active' },
              { value: 1, label: 'Inactive' },
            ],
          },
          statuscode: {
            dataverseType: 'status',
            statuses: [
              { value: 1, label: 'Active', state: 0 },
              { value: 2, label: 'Inactive', state: 1 },
            ],
            options: [
              { value: 1, label: 'Active', state: 0 },
              { value: 2, label: 'Inactive', state: 1 },
            ],
          },
        },
        relationships: {
          contact_customer_accounts: {
            entity: 'contact',
            from: 'accountid',
            to: 'parentcustomerid',
            many: true,
            schemaName: 'contact_customer_accounts',
            ...cascade,
          },
          account_tags: {
            entity: 'tag',
            from: 'accountid',
            to: 'tagid',
            many: true,
            intersect: { entity: 'account_tag', from: 'accountid', to: 'tagid' },
          },
        },
      },
      contact: {
        entitySet: 'contacts',
        idColumn: 'contactid',
        nameColumn: 'fullname',
        fields: {
          fullname: { dataverseType: 'nvarchar' },
          parentcustomerid: { dataverseType: 'lookup', targets: ['account'] },
        },
        relationships: {
          parentcustomerid: {
            entity: 'account',
            from: 'parentcustomerid',
            to: 'accountid',
            many: false,
            schemaName: 'contact_customer_accounts',
            ...cascade,
          },
        },
      },
      tag: {
        entitySet: 'tags',
        idColumn: 'tagid',
        nameColumn: 'name',
        fields: { name: { dataverseType: 'nvarchar' } },
      },
      account_tag: { entitySet: 'account_tags', idColumn: 'account_tagid' },
    },
    tables: {
      account: [{ accountid: G(1), name: 'Contoso', statecode: 0, statuscode: 1, versionnumber: 5 }],
      contact: [
        {
          contactid: G(11),
          fullname: 'Ada',
          parentcustomerid: { id: G(1), logical_name: 'account', name: 'Contoso' },
          versionnumber: 3,
        },
        { contactid: G(12), fullname: 'Bob', versionnumber: 7 },
      ],
      tag: [{ tagid: G(21), name: 'Gold' }],
      account_tag: [{ account_tagid: G(31), accountid: G(1), tagid: G(21) }],
    },
    settings: { permissionMode: 'permissive' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      identityScope: 'configured',
      identity: { id: G(11), roles: [] },
      live: {},
      endpoints: [],
    },
  };
}

// The write headers reach Dataverse, for the tests about them; the portal's gateway drops them by default.
const LOCAL_WRITE_HEADERS = { webApiWriteHeaders: 'local' };
async function start(t, { state = fixture(), settings = SETTINGS, observed } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-write-semantics-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Write semantics\n');
  await fs.writeFile(path.join(directory, 'sitesetting.yml'), settingsYaml(settings));
  const app = await createSimulator({ sourceDir: directory, initial: state, watch: false, observed });
  ownedFixture(t).add(() => app.close());
  // app.state() clones the whole state, so read the token once.
  const csrf = app.csrf;
  const json = async (route, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(app.url + route, {
      method,
      headers: {
        __RequestVerificationToken: csrf,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  const rows = (table) => app.store.snapshot({ tables: [table] }).tables?.[table] ?? [];
  return { app, json, rows };
}
const enforced = (permissions) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = permissions;
  state.simulator.identity = { id: G(11), roles: ['Writer'] };
  return state;
};

test('Prefer return=representation is checked before the write; nothing commits when the read fails', async (t) => {
  // Create allowed, read denied: 403 90040120 and no new account.
  const createOnly = await start(t, {
    observed: LOCAL_WRITE_HEADERS,
    state: enforced([{ id: 'create', entity: 'account', scope: 'global', roles: ['Writer'], operations: ['create'] }]),
  });
  const denied = await createOnly.json('/_api/accounts?$select=name', {
    method: 'POST',
    body: { name: 'New' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, '90040120');
  assert.equal(createOnly.rows('account').length, 1, 'no committed row');
  // An unknown $select column fails before the write too.
  const open = await start(t, { observed: LOCAL_WRITE_HEADERS });
  const badSelect = await open.json('/_api/accounts?$select=nosuchcolumn', {
    method: 'POST',
    body: { name: 'New' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(badSelect.status, 400);
  assert.equal(open.rows('account').length, 1);
  // A row outside the caller's read scope rolls the write back (403, nothing committed).
  const scoped = await start(t, {
    observed: LOCAL_WRITE_HEADERS,
    state: enforced([
      { id: 'create', entity: 'contact', scope: 'global', roles: ['Writer'], operations: ['create'] },
      { id: 'self', entity: 'contact', scope: 'self', roles: ['Writer'], operations: ['read'] },
    ]),
  });
  const outside = await scoped.json('/_api/contacts?$select=fullname', {
    method: 'POST',
    body: { fullname: 'Eve' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(outside.status, 403);
  assert.equal(outside.body.error.code, '90040120');
  assert.equal(scoped.rows('contact').length, 2, "the rolled-back contact isn't stored");
  // An unreadable $expand target fails before an update is applied.
  const update = await start(t, {
    observed: LOCAL_WRITE_HEADERS,
    state: enforced([
      { id: 'accounts', entity: 'account', scope: 'global', roles: ['Writer'], operations: ['read', 'update'] },
    ]),
  });
  const expand = await update.json(
    `/_api/accounts(${G(1)})?$select=name&$expand=contact_customer_accounts($select=fullname)`,
    {
      method: 'PATCH',
      body: { name: 'Renamed' },
      headers: { Prefer: 'return=representation' },
    },
  );
  assert.equal(expand.status, 403);
  assert.equal(update.rows('account')[0].name, 'Contoso', "the update didn't commit");
  // A permitted representation still answers 201 with the new row.
  const created = await open.json('/_api/accounts?$select=name', {
    method: 'POST',
    body: { name: 'Fabrikam' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Fabrikam');
});

function polymorphicFixture() {
  const state = enforced([
    {
      id: 'accounts',
      entity: 'account',
      scope: 'global',
      roles: ['Writer'],
      operations: ['read', 'update', 'appendTo'],
    },
    { id: 'contacts', entity: 'contact', scope: 'global', roles: ['Writer'], operations: ['read', 'update', 'append'] },
  ]);
  const contact = state.mappings.contact;
  contact.fields.parentcustomerid = { dataverseType: 'customer', targets: ['account', 'contact'] };
  contact.relationships = {
    parentcustomerid_account: contact.relationships.parentcustomerid,
    parentcustomerid_contact: { entity: 'contact', from: 'parentcustomerid', to: 'contactid', many: false },
  };
  state.tables.contact.push({ contactid: G(1), fullname: 'Contact with account ID' });
  state.tables.contact[0].parentcustomerid = { id: G(1), logical_name: 'contact' };
  state.tables.contact[1].parentcustomerid = { id: G(1), logical_name: 'account' };

  return state;
}

// @test-kind security: a same-ID relationship on a different table cannot supply parent access or expanded records.
test('portal expansion and parent grants distinguish equal IDs on different tables', async (t) => {
  const settings = {
    ...SETTINGS,
    'Webapi/contact/fields': 'fullname,parentcustomerid,parentcustomerid_account,parentcustomerid_contact',
  };
  const { json } = await start(t, { state: polymorphicFixture(), settings });
  const parent = await json(`/_api/accounts(${G(1)})?$select=name&$expand=contact_customer_accounts($select=fullname)`);
  assert.equal(parent.status, 200);
  assert.deepEqual(
    parent.body.contact_customer_accounts.map((row) => row.fullname),
    ['Bob'],
  );
  const child = await json(
    `/_api/contacts(${G(11)})?$select=fullname&$expand=parentcustomerid_account($select=name),parentcustomerid_contact($select=fullname)`,
  );
  assert.equal(child.status, 200);
  assert.equal(child.body.parentcustomerid_account, null);
  assert.equal(child.body.parentcustomerid_contact.fullname, 'Contact with account ID');
  const state = polymorphicFixture();
  Object.assign(state.permissions[1], {
    scope: 'parent',
    parentPermissionId: 'accounts',
    relationship: { entity: 'account', from: 'parentcustomerid', to: 'accountid' },
  });
  const restricted = await start(t, { state, settings });
  const visible = await restricted.json('/_api/contacts?$select=fullname');
  assert.equal(visible.status, 200);
  assert.deepEqual(
    visible.body.value.map((row) => row.fullname),
    ['Bob'],
  );
});

// @test-kind security: a typed customer ID cannot qualify through a grant for the other target.
test('contact and account grants check the type of a polymorphic lookup', () => {
  const identity = { roles: ['Writer'], id: G(1), contactId: G(1), accountId: G(1) };
  for (const [scope, expected] of [
    ['account', 'Bob'],
    ['contact', 'Ada'],
  ]) {
    const state = polymorphicFixture();
    Object.assign(state.permissions[1], { scope, field: 'parentcustomerid' });
    const store = new DataStore({ state });
    const names = store.query('contact', { $select: 'fullname' }, identity).value.map((row) => row.fullname);
    assert.deepEqual(names, [expected]);
  }
});

// @test-kind security: an inverse grant via a contact's parent must identify an account, even when IDs overlap.
test('an inverse contact grant checks the referenced table as well as the parent ID', () => {
  const state = polymorphicFixture();
  state.permissions[0] = {
    entity: 'account',
    roles: ['Writer'],
    scope: 'contact',
    operations: ['read'],
    identityRelationship: { entity: 'contact', from: 'accountid', to: 'parentcustomerid', many: true },
  };
  const store = new DataStore({ state });
  const accounts = (contactId) =>
    store.query('account', { $select: 'name' }, { roles: ['Writer'], contactId }).value.map((row) => row.name);
  assert.deepEqual(accounts(G(11)), []);
  assert.deepEqual(accounts(G(12)), ['Contoso']);
});

// @test-kind security: a collection unlink cannot clear another table's lookup when IDs collide.
test('a portal unlink checks a polymorphic parent by table and ID', async (t) => {
  const state = polymorphicFixture();
  const { json, rows } = await start(t, { state });
  const child = (id) => rows('contact').find((row) => row.contactid === id);
  const unlink = (id) => json(`/_api/accounts(${G(1)})/contact_customer_accounts(${id})/$ref`, { method: 'DELETE' });
  const before = child(G(11));
  assert.equal((await unlink(G(11))).status, 204);
  assert.deepEqual(child(G(11)), before);
  assert.equal((await unlink(G(12))).status, 204);
  assert.equal(child(G(12)).parentcustomerid, null);
});

test("one-to-many associations update the referencing row's version and modifiedon", async (t) => {
  const { json, rows } = await start(t, { observed: LOCAL_WRITE_HEADERS });
  const before = rows('contact').find((row) => row.contactid === G(12));
  const etag = (await json(`/_api/contacts(${G(12)})?$select=fullname`)).body['@odata.etag'];
  assert.equal(etag, 'W/"7"');
  const linked = await json(`/_api/accounts(${G(1)})/contact_customer_accounts/$ref`, {
    method: 'POST',
    body: { '@odata.id': `/_api/contacts(${G(12)})` },
  });
  assert.equal(linked.status, 204);
  const after = rows('contact').find((row) => row.contactid === G(12));
  assert.equal(after.versionnumber, 8);
  assert.notEqual(after.modifiedon, before.modifiedon);
  // The earlier ETag no longer matches, so a stale update fails.
  const stale = await json(`/_api/contacts(${G(12)})`, {
    method: 'PATCH',
    body: { fullname: 'Bobby' },
    headers: { 'If-Match': etag },
  });
  assert.equal(stale.status, 412);
  const unlinked = await json(`/_api/accounts(${G(1)})/contact_customer_accounts(${G(12)})/$ref`, { method: 'DELETE' });
  assert.equal(unlinked.status, 204);
  assert.equal(rows('contact').find((row) => row.contactid === G(12)).versionnumber, 9);
});

// Navigation names are case-sensitive (OData): a bind on a name no relationship declares answers the undeclared-property
// error (0x80048d19) and stores nothing, never a raw key; the declared navigation still binds.
test('an @odata.bind on an undeclared navigation name answers 400 0x80048d19 and stores nothing', async (t) => {
  // Listed in the wrong case too: a name the list does not hold exactly is refused before its navigation is read.
  const settings = { ...SETTINGS, 'Webapi/contact/fields': 'fullname,parentcustomerid,ParentCustomerId' };
  const { app, json, rows } = await start(t, { settings });
  // The portal /_api wraps it in its generic 9004010A envelope (webapi-handler.mjs payload errors).
  const wrong = await json('/_api/contacts', {
    method: 'POST',
    body: { fullname: 'Wrong case', 'ParentCustomerId@odata.bind': `/accounts(${G(1)})` },
  });
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.equal(wrong.body.error.code, '9004010A');
  // The store write every writer reaches (Web API, portal, SDK, connector) refuses it with the native inner code.
  assert.throws(
    () =>
      app.store.createRecord(
        'contact',
        { fullname: 'Direct', 'ParentCustomerId@odata.bind': `/accounts(${G(1)})` },
        { admin: true },
      ),
    (error) =>
      error.status === 400 &&
      error.details?.innerCode === '0x80048d19' &&
      /An undeclared property 'ParentCustomerId'/.test(error.message),
  );
  assert.equal(rows('contact').length, 2);
  assert.equal(
    rows('contact').some((row) => Object.hasOwn(row, 'ParentCustomerId')),
    false,
  );
  const right = await json('/_api/contacts', {
    method: 'POST',
    body: { fullname: 'Right case', 'parentcustomerid@odata.bind': `/accounts(${G(1)})` },
  });
  assert.equal(right.status, 204, JSON.stringify(right.body));
  assert.equal(rows('contact').find((row) => row.fullname === 'Right case')?.parentcustomerid?.id, G(1));
});

test("deleting a referenced row applies the relationship's CascadeDelete", async () => {
  const store = (cascadeDelete) => new DataStore({ state: fixture({ cascadeDelete }) });
  // Restrict refuses the delete while a contact references the account.
  const restrict = store('Restrict');
  await assert.rejects(
    restrict.remove('account', G(1), { admin: true }),
    (error) => error.status === 405 && error.details.innerCode === '0x80040227',
  );
  assert.equal(restrict.state.tables.account.length, 1);
  // Cascade deletes the referencing contact; the intersect row goes with the account.
  const cascade = store('Cascade');
  await cascade.remove('account', G(1), { admin: true });
  assert.deepEqual(
    cascade.state.tables.contact.map((row) => row.contactid),
    [G(12)],
  );
  assert.deepEqual(cascade.state.tables.account_tag, []);
  // RemoveLink clears the lookup through the update pipeline.
  const removeLink = store('RemoveLink');
  await removeLink.remove('account', G(1), { admin: true });
  const ada = removeLink.state.tables.contact.find((row) => row.contactid === G(11));
  assert.equal(ada.parentcustomerid, null);
  assert.equal(ada.versionnumber, 4);
  // NoCascade leaves the contact; no imported configuration means RemoveLink, recorded.
  const none = store('NoCascade');
  await none.remove('account', G(1), { admin: true });
  assert.equal(none.state.tables.contact.find((row) => row.contactid === G(11)).parentcustomerid.id, G(1));
  const defaulted = store(undefined);
  await defaulted.remove('account', G(1), { admin: true });
  assert.equal(defaulted.state.tables.contact.find((row) => row.contactid === G(11)).parentcustomerid, null);
  assert.equal(defaulted.cascadeDiagnostics()[0].code, 'CASCADE_DELETE_DEFAULTED');
});

test('a Restrict delete answers 405 CDSError with CannotDeleteDueToAssociation', async (t) => {
  const { json, rows } = await start(t, { state: fixture({ cascadeDelete: 'Restrict' }) });
  const response = await json(`/_api/accounts(${G(1)})`, { method: 'DELETE' });
  assert.equal(response.status, 405);
  assert.equal(response.body.error.code, '9004010D');
  assert.equal(response.body.error.innererror.code, '0x80040227');
  assert.equal(rows('account').length, 1);
});

test("numeric writes stay inside Edm.Int32 and the column's MinValue/MaxValue", async (t) => {
  const { json, rows } = await start(t);
  const cases = [
    [{ employees: 2147483648 }, '0x80048d19'],
    [{ employees: 501 }, '0x8004432f'],
    [{ employees: -1 }, '0x8004432f'],
    [{ revenue: -0.01 }, '0x80044330'],
    [{ revenue: 1000000.01 }, '0x80044330'],
  ];
  for (const [body, innerCode] of cases) {
    const response = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.error.code, '9004010D');
    assert.equal(response.body.error.innererror.code, innerCode, JSON.stringify(body));
  }
  assert.equal(rows('account')[0].employees, undefined, 'nothing was written');
  assert.equal(
    (await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { employees: 500, revenue: 1000000 } })).status,
    204,
  );
});

test("choice writes use the exported options and a status reason of the record's status", async (t) => {
  const { json, rows } = await start(t);
  const option = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { industrycode: 3 } });
  assert.equal(option.status, 400);
  assert.equal(option.body.error.innererror.code, '0x8004431a');
  const mismatch = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { statecode: 1, statuscode: 1 } });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error.innererror.code, '0x80048408');
  const created = await json('/_api/accounts', {
    method: 'POST',
    body: { name: 'Inactive', statecode: 0, statuscode: 2 },
  });
  assert.equal(created.status, 400, 'a create checks the combination too');
  // A status alone takes its default reason; a valid pair saves.
  assert.equal((await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { statecode: 1 } })).status, 204);
  assert.equal(rows('account')[0].statuscode, 2);
  assert.equal(
    (await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { statecode: 0, statuscode: 1, industrycode: 2 } }))
      .status,
    204,
  );
});

test('invalid exported state or status options use the state/status validation contract and preserve the row', async (t) => {
  const { json, rows } = await start(t, {
    observed: { webApiErrorDetails: 'diagnostic' },
  });
  for (const body of [{ statecode: 999 }, { statuscode: 999 }, { statecode: 999, statuscode: 999 }]) {
    const before = rows('account');
    const response = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, '9004010D');
    assert.equal(response.body.error.innererror.code, '0x80048408');
    assert.equal(
      response.body.error.innererror.message,
      'State code is invalid or state code is valid but status code is invalid for a specified state code.',
    );
    assert.deepEqual(rows('account'), before, 'failed state/status input must not change rows or versions');
  }
});

test('a PATCH upsert whose key is not a GUID answers 400 and stores no row; an existing non-GUID row still updates', async (t) => {
  const state = fixture();
  state.tables.tag.push({ tagid: 'i1', name: 'Ink' });
  const { json, rows } = await start(t, { state, observed: LOCAL_WRITE_HEADERS });
  const before = rows('account');
  const refused = await json('/_api/accounts(notaguid)', { method: 'PATCH', body: { name: 'Stray' } });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, '9004010A');
  assert.deepEqual(rows('account'), before, 'no row was stored under the non-GUID key');
  assert.equal((await json('/_api/tags(i1)', { method: 'PATCH', body: { name: 'Ink 2' } })).status, 204);
  assert.equal(rows('tag').find((row) => row.tagid === 'i1').name, 'Ink 2');
});

// @test-kind observation: Repeated portal status faults distinguish an unknown reason from a reason for another state.
test('the OData portal error wrapper uses the schema name and committed state for a rejected status', async (t) => {
  const state = fixture();
  state.mappings.account.dataverseMetadata = { schemaName: 'Account' };
  const { json, rows } = await start(t, {
    state,
    observed: { webApiErrorDetails: 'odata-wrapper', evidence: 'Invented status schema and portal errors' },
  });
  for (const [statuscode, detail] of [
    [2, ' for state code AccountState.Active'],
    [55, ''],
  ]) {
    const response = await json('/_api/accounts(' + G(1) + ')', { method: 'PATCH', body: { statuscode } });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.innererror.code, '0x80048408');
    assert.equal(
      response.body.error.innererror.message,
      statuscode + ' is not a valid status code' + detail + ' on account with Id ' + G(1) + '.',
    );
    assert.equal(rows('account')[0].statuscode, 1);
  }
});

// @test-kind observation: 2026-12-15 hosted keyed collection navigation refused the parent projection before reading the child.
test('a keyed collection member uses the parent all-columns refusal without revealing a child', async (t) => {
  const { json } = await start(t);
  for (const key of [G(11), G(42)]) {
    const path = `/_api/accounts(${G(1)})/contact_customer_accounts(${key})?$select=fullname`;
    const { status, body } = await json(path);
    assert.equal(status, 403);
    assert.equal(body.error.code, '90040101');
    assert.equal(body.error.message, 'Attribute All Columns in table account is not enabled for Web Api.');
    assert.equal((await json(path, { method: 'DELETE' })).status, 404);
  }
});

// @test-kind security+observation: 2026-12-15 hosted collection DELETE cleared a lookup even though POST was refused; recorded 2026-12-24, two runs: that DELETE asks Webapi/<table>/fields for no name. Without table permissions it stays refused.
test('observed one-to-many unlink clears the lookup while POST stays refused', async (t) => {
  const settings = { ...SETTINGS, 'Webapi/account/fields': 'accountid,name' };
  const observed = {
    webApiCollectionUnlink: 'lookup',
    webApiWriteResponse: 'portal-empty-204',
    evidence: 'Invented portal with observed lookup unlinking',
  };
  const base = `/_api/accounts(${G(1)})/contact_customer_accounts`;
  const keyed = `${base}(${G(11)})/$ref`;
  const remove = (sim, path) => sim.json(path, { method: 'DELETE' });
  const parent = (sim) => sim.rows('contact').find((row) => row.contactid === G(11)).parentcustomerid;
  const denied = await start(t, { settings, observed, state: enforced([]) });
  assert.equal((await remove(denied, keyed)).status, 403);
  assert.equal(parent(denied).id, G(1));
  for (const byId of [false, true]) {
    const sim = await start(t, { settings, observed });
    const id = sim.app.url + `/_api/contacts(${G(11)})`;
    const result = await remove(sim, byId ? base + '/$ref?$id=' + encodeURIComponent(id) : keyed);
    assert.equal(result.status, 204, JSON.stringify(result.body));
    assert.equal(result.headers.has('content-type'), false);
    assert.equal(parent(sim), null);
    const create = await sim.json(base + '/$ref', { method: 'POST', body: { '@odata.id': id } });
    assert.equal(create.status, 403);
    assert.equal(parent(sim), null);
  }
});

// @test-kind security+observation: recorded 2026-12-24, two runs: DELETE of the $ref of a lookup or of a one-to-many link answers 204 with neither the lookup nor the navigation in Webapi/<table>/fields, from either side; an encoded $id answers 400; POST and PUT of $ref still ask for their names. A many-to-many link was not recorded and keeps the check.
test('a DELETE of a lookup, one-to-many or many-to-many $ref asks for no field name', async (t) => {
  const settings = { ...SETTINGS, 'Webapi/account/fields': 'name', 'Webapi/contact/fields': 'fullname' };
  const fromParent = `/_api/accounts(${G(1)})/contact_customer_accounts`;
  const fromChild = `/_api/contacts(${G(11)})/parentcustomerid/$ref`;
  const tag = `/_api/accounts(${G(1)})/account_tags(${G(21)})/$ref`;
  const refusal = ({ status, body }) => [status, body?.error?.code];
  const parent = (sim) => sim.rows('contact').find((row) => row.contactid === G(11)).parentcustomerid;
  for (const observed of [undefined, { webApiCollectionUnlink: 'lookup', evidence: 'Invented portal' }]) {
    for (const route of [`${fromParent}(${G(11)})/$ref`, fromChild]) {
      const sim = await start(t, { settings, observed });
      const removed = await sim.json(route, { method: 'DELETE' });
      assert.equal(removed.status, 204, `${route} ${JSON.stringify(removed.body)}`);
      assert.equal(parent(sim), null, route);
    }
    const sim = await start(t, { settings, observed });
    const body = { '@odata.id': `${sim.app.url}/_api/contacts(${G(12)})` };
    const post = await sim.json(`${fromParent}/$ref`, { method: 'POST', body });
    assert.deepEqual(refusal(post), [403, '90040101']);
    const put = await sim.json(fromChild, {
      method: 'PUT',
      body: { '@odata.id': `${sim.app.url}/_api/accounts(${G(1)})` },
    });
    assert.deepEqual(refusal(put), [403, '90040101']);
    // A many-to-many link too (online-behaviour-parity list-bh-notelinks standard-plain, 2026-12-25, two runs).
    const many = await sim.json(tag, { method: 'DELETE' });
    assert.equal(many.status, 204, JSON.stringify(many.body));
    assert.equal(sim.rows('account_tag').length, 0);
  }
  // Not recorded, so still asked: tables whose list is missing.
  const unlisted = await start(t, {
    settings: Object.fromEntries(Object.entries(SETTINGS).filter(([name]) => !name.endsWith('/fields'))),
  });
  for (const route of [`${fromParent}(${G(11)})/$ref`, fromChild, tag])
    assert.deepEqual(refusal(await unlisted.json(route, { method: 'DELETE' })), [403, '90040101'], route);
  assert.equal(parent(unlisted).id, G(1));
  const encoded = await start(t, { settings });
  const id = encodeURIComponent(`${encoded.app.url}/_api/contacts(${G(11)})`);
  const answer = await encoded.json(`${fromParent}/$ref?$id=${id}`, { method: 'DELETE' });
  assert.deepEqual(refusal(answer), [400, '9004010D']);
  assert.equal(answer.body.error.innererror.code, '0x80060888');
  assert.equal(parent(encoded).id, G(1));
});

// @test-kind observation+security: 2026-12-15 portal recorded a new child ETag for DELETE $ref?$id after a prior unlink and denied relink.
test('observed $id removal touches an already null lookup only after authorization', async (t) => {
  const settings = { ...SETTINGS, 'Webapi/account/fields': 'accountid,name' };
  const observed = { webApiCollectionUnlink: 'lookup', evidence: 'Hosted second removal by ID' };
  const base = `/_api/accounts(${G(1)})/contact_customer_accounts`;
  const child = `/_api/contacts(${G(11)})`;
  const byId = (sim) => sim.json(base + '/$ref?$id=' + encodeURIComponent(sim.app.url + child), { method: 'DELETE' });
  const row = (sim) => sim.rows('contact').find((item) => item.contactid === G(11));
  const sim = await start(t, { settings, observed });
  const etag = async () => (await sim.json(child + '?$select=fullname')).body['@odata.etag'];
  assert.equal((await sim.json(`${base}(${G(11)})/$ref`, { method: 'DELETE' })).status, 204);
  const cleared = await etag();
  assert.ok(cleared);
  assert.equal(row(sim).parentcustomerid, null);
  const rebound = await sim.json(base + '/$ref', { method: 'POST', body: { '@odata.id': sim.app.url + child } });
  assert.equal(rebound.status, 403);
  assert.equal(await etag(), cleared);
  assert.equal((await byId(sim)).status, 204);
  assert.equal(row(sim).parentcustomerid, null);
  assert.notEqual(await etag(), cleared);

  const unrelated = fixture();
  unrelated.tables.contact[0].parentcustomerid.id = G(2);
  const denied = enforced([]);
  denied.tables.contact[0].parentcustomerid = null;
  const ordinary = fixture();
  ordinary.tables.contact[0].parentcustomerid = null;
  for (const [options, status] of [
    [{ state: denied, settings, observed }, 403],
    [{ state: ordinary }, 204],
    [{ state: unrelated, settings, observed }, 204],
  ]) {
    const other = await start(t, options);
    const before = row(other);
    assert.equal((await byId(other)).status, status);
    assert.deepEqual(row(other), before);
  }
});
