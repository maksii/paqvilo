// @test-kind observation: dec17-portal scope-item-contact-parent contact.a and contact.b (runs a and b, paqvilo-developer webapi-contract-parity): under a Contact-scope create grant a Web API POST without the contact bind answered 204, also when it bound another lookup, and the row's later Delete answered 403; reproduced only with observed.contactScopeUnboundCreate admit
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';

const member = { contactId: 'c1', roles: ['Member'] };
const anonymous = { roles: ['Member'] };
const admits = { contactScopeUnboundCreate: 'admit', evidence: 'Invented observation' };

// A ticket table whose only grant is Contact-scope through its own contact lookup, and a Global folder grant.
const state = () => ({
  settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
  mappings: {
    contact: { idColumn: 'contactid', entitySet: 'contacts' },
    folder: { idColumn: 'folderid', entitySet: 'folders' },
    ticket: {
      idColumn: 'ticketid',
      entitySet: 'tickets',
      relationships: {
        owner: { entity: 'contact', from: 'owner', to: 'contactid' },
        folderref: { entity: 'folder', from: 'folderref', to: 'folderid' },
      },
    },
  },
  tables: {
    contact: [{ contactid: 'c1' }, { contactid: 'c2' }],
    folder: [{ folderid: 'f1' }],
    ticket: [],
  },
  permissions: [
    { id: 'folders', entity: 'folder', roles: ['Member'], operations: ['read', 'append'], scope: 'global' },
    { id: 'contacts', entity: 'contact', roles: ['Member'], operations: ['read', 'append'], scope: 'global' },
    {
      id: 'own-tickets',
      entity: 'ticket',
      roles: ['Member'],
      operations: ['read', 'create', 'update', 'delete', 'appendTo'],
      scope: 'contact',
      field: 'owner',
    },
  ],
});
const storeOf = async (observed) => {
  const store = new DataStore({ state: state() });
  store.setObserved(observed);
  return store.init();
};
const EVERY_RIGHT = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
/** The same store with these rights on the permission, in Contact or in Account scope. */
const storeWith = (observed, operations, scope = 'contact') => {
  const seeded = state();
  Object.assign(seeded.permissions[2], { operations, scope });
  const store = new DataStore({ state: seeded });
  store.setObserved(observed);
  return store.init();
};
const denied = (error) => error?.code === 'PermissionDenied';

// @test-kind security: privilege check: without observed.contactScopeUnboundCreate (and with contact-required) a Contact-scope create grant refuses a new row that names no contact
test('by default a Contact-scope create grant refuses a new row that names no contact', async () => {
  for (const observed of [null, { contactScopeUnboundCreate: 'contact-required', evidence: 'Invented observation' }]) {
    const store = await storeOf(observed);
    await assert.rejects(store.create('ticket', { title: 'unbound' }, member), denied);
    await assert.rejects(store.create('ticket', { title: 'folder only', folderref: 'f1' }, member), denied);
    assert.equal(store.snapshot().tables.ticket.length, 0);
  }
});

test('with contactScopeUnboundCreate admit a contactless create, and its other lookup bind, are admitted', async () => {
  const store = await storeOf(admits);
  const plain = await store.create('ticket', { title: 'unbound' }, member);
  const filed = await store.create('ticket', { title: 'folder only', folderref: 'f1' }, member);
  assert.equal(store.snapshot().tables.ticket.length, 2);
  // The scope still governs the rows afterwards: they name no contact.
  await assert.rejects(store.remove('ticket', plain.ticketid, member), denied);
  await assert.rejects(store.update('ticket', filed.ticketid, { title: 'renamed' }, member), denied);
});

/** The rights of the one Contact permission with which a create without a contact is recorded for a signed-in visitor. */
const RECORDED_RIGHTS = [
  ['create'],
  ['create', 'read'],
  ['create', 'read', 'update'],
  ['create', 'read', 'update', 'append', 'appendTo'],
  EVERY_RIGHT,
];
const key = (rights) => EVERY_RIGHT.filter((right) => rights.includes(right)).join();
/** Every set of rights that has Create. */
const CREATE_SETS = Array.from({ length: 32 }, (_, bits) => [
  'create',
  ...EVERY_RIGHT.filter((right) => right !== 'create').filter((_right, index) => bits & (1 << index)),
]);

// @test-kind observation: recorded in two runs each, with every right on two sites: a signed-in visitor whose permission on the table has Contact scope creates a row without a contact through the Web API with Create alone, Create and Read, these and Write, every right but Delete, and every right
test('by default a Web API create of a signed-in visitor with recorded rights needs no contact', async () => {
  for (const rights of RECORDED_RIGHTS) {
    const store = await storeWith(null, rights);
    const row = await store.create('ticket', { title: 'unbound' }, member, { webApiCreate: true });
    assert.equal(row.owner ?? null, null, rights.join());
    assert.equal(store.snapshot().tables.ticket.length, 1);
    await assert.rejects(store.remove('ticket', row.ticketid, member), denied);
  }
  const store = await storeWith(null, EVERY_RIGHT);
  await store.create('ticket', { title: 'folder only', folderref: 'f1' }, member, { webApiCreate: true });
});

// @test-kind observation: recorded on one site, two runs: a visitor who is not signed in, one permission with every right in Contact or in Account scope, a Web API request that names no other row
test('by default a Web API create of a visitor who is not signed in needs no contact and no account', async () => {
  for (const scope of ['contact', 'account']) {
    const store = await storeWith(null, EVERY_RIGHT, scope);
    const row = await store.create('ticket', { title: 'unbound' }, anonymous, { webApiCreate: true });
    assert.equal(store.snapshot().tables.ticket.length, 1);
    assert.equal(row.owner ?? null, null);
  }
});

// @test-kind security: privilege check: a row with an empty contact or account lookup stays closed to a visitor who is not signed in: no read, no change, no bind, no delete, in every state of the setting
test('a row with an empty lookup is never open to a visitor who is not signed in', async () => {
  for (const scope of ['contact', 'account'])
    for (const observed of [null, admits]) {
      const store = await storeWith(observed, EVERY_RIGHT, scope);
      const seeded = await store.create('ticket', { title: 'by an administrator' }, { admin: true });
      const own = await store
        .create('ticket', { title: 'unbound' }, anonymous, { webApiCreate: true })
        .catch(() => null);
      for (const row of [seeded, own].filter(Boolean)) {
        const stored = store.findByKey(store.resolveMapping('ticket'), row.ticketid, { readOnly: true });
        for (const right of EVERY_RIGHT.filter((name) => name !== 'create'))
          assert.equal(store.allowed('ticket', right, stored, anonymous), false, `${scope} ${right}`);
        await assert.rejects(store.update('ticket', row.ticketid, { title: 'changed' }, anonymous), denied);
        await assert.rejects(store.update('ticket', row.ticketid, { owner: 'c1' }, anonymous), denied);
        await assert.rejects(store.remove('ticket', row.ticketid, anonymous), denied);
      }
    }
});

// @test-kind security: privilege check: what the recording of a visitor who is not signed in does not cover stays refused, and the finding says what is not recorded: fewer rights, a second lookup, and an Account scope for a signed-in visitor
test('by default the creates next to the recorded ones are refused, and the finding says why', async () => {
  const webApi = { webApiCreate: true };
  const withAccount = { ...member, accountId: 'a1' };
  const fewer = EVERY_RIGHT.filter((right) => right !== 'delete');
  for (const [scope, rights, row, visitor, reason] of [
    ['contact', fewer, { title: 'fewer' }, anonymous, /gives exactly Read, Create, Write, Append, Append To\)/],
    ['account', fewer, { title: 'fewer' }, anonymous, /gives exactly Read, Create, Write, Append, Append To\)/],
    ['contact', EVERY_RIGHT, { folderref: 'f1' }, anonymous, /the row names a row of another lookup\)/],
    ['account', EVERY_RIGHT, { folderref: 'f1' }, anonymous, /the row names a row of another lookup\)/],
    ['account', EVERY_RIGHT, { title: 'signed in' }, member, /signed in and the permission own-tickets has Account/],
    ['account', EVERY_RIGHT, { title: 'account' }, withAccount, /signed in and the permission own-tickets has Account/],
  ]) {
    const store = await storeWith(null, rights, scope);
    const error = await store.create('ticket', row, visitor, webApi).catch((refusal) => refusal);
    assert.ok(denied(error), `${scope} ${JSON.stringify(row)}`);
    const { message } = error.details.permissionDiagnostic;
    assert.match(message, reason);
    assert.match(message, new RegExp(`The new row leaves its ${scope} column owner empty`));
    assert.equal(message.includes('set observed.contactScopeUnboundCreate'), false);
    assert.equal(store.snapshot().tables.ticket.length, 0);
  }
});

// @test-kind security: privilege check: the default admits the recorded create only; a bound foreign contact, every other set of rights and a create that is neither a Web API request nor a basic form are still refused, with and without a sign-in, and contact-required refuses the recorded ones too
test('by default every other create without the contact of the visitor is refused', async () => {
  const webApi = { webApiCreate: true };
  const refused = async (store, row, visitor, options) => {
    await assert.rejects(store.create('ticket', row, visitor, options), denied);
    assert.equal(store.snapshot().tables.ticket.length, 0);
  };
  const store = await storeWith(null, EVERY_RIGHT);
  await refused(store, { title: 'foreign', owner: 'c2' }, member, webApi);
  await refused(store, { title: 'foreign', owner: 'c2' }, anonymous, webApi);
  const strict = { contactScopeUnboundCreate: 'contact-required' };
  for (const visitor of [member, anonymous]) {
    await refused(store, { title: 'no Web API request' }, visitor, {});
    await refused(await storeWith(strict, EVERY_RIGHT), { title: 'strict' }, visitor, webApi);
  }
  const form = { ...member, basicForm: true };
  for (const [visitor, options, recorded] of [
    [member, webApi, RECORDED_RIGHTS],
    [anonymous, webApi, [EVERY_RIGHT]],
    [form, {}, [['create', 'read', 'update', 'append', 'appendTo']]],
    [{ ...anonymous, basicForm: true }, {}, []],
  ]) {
    const others = CREATE_SETS.filter((rights) => !recorded.some((known) => key(known) === key(rights)));
    assert.equal(others.length, CREATE_SETS.length - recorded.length);
    for (const rights of others)
      await refused(await storeWith(null, rights), { title: rights.join() }, visitor, options);
  }
});

// @test-kind security: privilege check: with observed.contactScopeUnboundCreate admit a new row that names another contact is still refused, and an existing contactless row still needs the scope for Append To
test('with contactScopeUnboundCreate admit a row naming another contact, or a later bind, still needs the scope', async () => {
  const store = await storeOf(admits);
  await assert.rejects(store.create('ticket', { title: 'foreign', owner: 'c2' }, member), denied);
  const own = await store.create('ticket', { title: 'own', owner: 'c1' }, member);
  assert.equal(own.owner?.id ?? own.owner, 'c1');
  const plain = await store.create('ticket', { title: 'unbound' }, member);
  await assert.rejects(store.update('ticket', plain.ticketid, { folderref: 'f1' }, member), denied);
});

// @test-kind observation: dec17-portal scope-item-contact-parent contactread.a and contactread.b (runs a and b): under a Parent-scope create grant of a Global root, a POST that named no parent but bound a contact answered 204; parentScopeUnboundCreate parent-required still refuses it
test('an unbound create under a Parent scope may bind another lookup', async () => {
  const parentState = state();
  parentState.permissions[2] = {
    id: 'folder-tickets',
    entity: 'ticket',
    roles: ['Member'],
    operations: ['read', 'create', 'appendTo'],
    scope: 'parent',
    parentPermissionId: 'folders',
    relationship: { entity: 'folder', from: 'folderref', to: 'folderid' },
  };
  for (const [observed, admitted] of [
    [{ parentScopeUnboundCreate: 'global-chain', evidence: 'Invented observation' }, true],
    [null, true],
    [{ parentScopeUnboundCreate: 'parent-required', evidence: 'Invented observation' }, false],
  ]) {
    const store = new DataStore({ state: structuredClone(parentState) });
    store.setObserved(observed);
    await store.init();
    const created = store.create('ticket', { title: 'contact only', owner: 'c1' }, member);
    if (admitted) await created;
    else await assert.rejects(created, denied);
    assert.equal(store.snapshot().tables.ticket.length, admitted ? 1 : 0);
  }
});
