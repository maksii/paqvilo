// @test-kind observation: dec17-portal scope-item-contact-parent contact.a and contact.b (runs a and b, paqvilo-developer webapi-contract-parity): under a Contact-scope create grant a Web API POST without the contact bind answered 204, also when it bound another lookup, and the row's later Delete answered 403; reproduced only with observed.contactScopeUnboundCreate admit
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';

const member = { contactId: 'c1', roles: ['Member'] };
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
