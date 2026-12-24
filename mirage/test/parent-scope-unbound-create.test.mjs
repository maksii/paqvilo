import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';

const member = { contactId: 'c1', accountId: 'a1', roles: ['Member'] };

const chainAdmits = { parentScopeUnboundCreate: 'global-chain', evidence: 'Invented observation' };
const storeOf = async (options, observed = chainAdmits) => {
  const store = new DataStore({ state: state(options) });
  store.setObserved(observed);
  return store.init();
};

const CUSTOM =
  '<fetch><entity name="folder"><filter><condition attribute="owner" operator="eq" value="c1"/></filter></entity></fetch>';

// A child table whose only create grant is a Parent-scope leaf under a parent table permission.
const state = ({ rootScope = 'global', rootEnabled = true } = {}) => ({
  settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
  mappings: {
    folder: { idColumn: 'folderid', entitySet: 'folders' },
    note: {
      idColumn: 'noteid',
      entitySet: 'notes',
      relationships: { folderref: { entity: 'folder', from: 'folderref', to: 'folderid' } },
    },
  },
  tables: {
    folder: [
      { folderid: 'own', owner: 'c1' },
      { folderid: 'foreign', owner: 'c2' },
    ],
    note: [],
  },
  permissions: [
    {
      id: 'folder-root',
      entity: 'folder',
      roles: ['Member'],
      operations: ['read', 'append'],
      scope: rootScope,
      ...(rootScope === 'contact' ? { field: 'owner' } : {}),
      ...(rootScope === 'custom' ? { imported: true, permissionFetchXml: CUSTOM } : {}),
      enabled: rootEnabled,
    },
    {
      id: 'note-leaf',
      entity: 'note',
      roles: ['Member'],
      operations: ['read', 'create', 'appendTo'],
      scope: 'parent',
      parentPermissionId: 'folder-root',
      relationship: { entity: 'folder', from: 'folderref', to: 'folderid' },
    },
  ],
});

// @test-kind security: privilege check: with observed.parentScopeUnboundCreate parent-required a Parent-scope create grant does not admit a new row that names no parent, even under an active Global root; by default it still needs the parent below a Custom Access root, below a permission that is switched off and, below a Self root, under enhanced authorization
test('parent-required refuses a new row that names no parent, and so does the default outside the recorded roots', async () => {
  const required = { parentScopeUnboundCreate: 'parent-required', evidence: 'Invented observation' };
  for (const [options, observed, enhanced = false] of [
    [{}, required],
    [{ rootScope: 'contact' }, required],
    [{ rootScope: 'self' }, required],
    [{ rootScope: 'self' }, null, true],
    [{ rootScope: 'custom' }, null],
    [{ rootEnabled: false }, null],
  ]) {
    const store = await storeOf(options, observed);
    if (enhanced) store.enhancedAuthorization = () => true;
    await assert.rejects(store.create('note', { title: 'unbound' }, member), (e) => e.code === 'PermissionDenied');
    assert.equal(store.snapshot().tables.note.length, 0);
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: a POST without a parent lookup answered 204 under an active Account, Contact and Self permission; an earlier capture shows the same under a Global one
test('by default a Parent-scope create grant admits a new row that names no parent', async () => {
  for (const [rootScope, observed, admitted] of [
    ['global', null, true],
    ['account', null, true],
    ['contact', null, true],
    ['self', null, true],
    ['account', chainAdmits, false],
    ['self', chainAdmits, false],
  ]) {
    const store = await storeOf({ rootScope }, observed);
    const created = store.create('note', { title: 'unbound' }, member);
    if (admitted) await created;
    else await assert.rejects(created, (e) => e.code === 'PermissionDenied');
    assert.equal(store.snapshot().tables.note.length, admitted ? 1 : 0, rootScope);
  }
});

// @test-kind observation: one hosted capture, signed-in contact: a portal Web API POST of a child row carrying only a text column and a staging key, with no parent lookup bound, answered 204 where the only active create grants were Parent-scope children of a Global root permission; reproduced only with observed.parentScopeUnboundCreate global-chain
test('observed global-chain lets a Parent-scope create grant admit a new row that names no parent', async () => {
  const store = await storeOf();
  const created = await store.create('note', { title: 'staged', stagingkey: 'k1' }, member);
  assert.equal(store.snapshot().tables.note.length, 1);
  assert.equal(store.snapshot().tables.note[0].noteid, created.noteid);
  assert.equal(store.snapshot().tables.note[0].folderref ?? null, null);
});

// @test-kind security: privilege check: with observed.parentScopeUnboundCreate global-chain an unbound Parent-scope create still needs the leaf's role and an active parent chain, and a row that names a parent still needs that parent through the chain
test('observed global-chain unbound Parent-scope create keeps the role, active-chain and bound-parent gates', async () => {
  const outsider = { ...member, roles: ['Other'] };
  let store = await storeOf();
  await assert.rejects(store.create('note', { title: 'x' }, outsider), (e) => e.code === 'PermissionDenied');
  assert.equal(store.snapshot().tables.note.length, 0);

  store = await storeOf({ rootEnabled: false });
  await assert.rejects(store.create('note', { title: 'x' }, member), (e) => e.code === 'PermissionDenied');
  assert.equal(store.snapshot().tables.note.length, 0);

  store = await storeOf({ rootScope: 'contact' });
  await store.create('note', { title: 'own', folderref: 'own' }, member);
  await assert.rejects(
    store.create('note', { title: 'foreign', folderref: 'foreign' }, member),
    (e) => e.code === 'PermissionDenied',
  );
  assert.deepEqual(
    store.snapshot().tables.note.map((row) => row.title),
    ['own'],
  );
});

// @test-kind security: privilege check: the unbound Parent-scope create was observed only under a Global root; a Contact-rooted chain still needs the parent
test('observed global-chain unbound Parent-scope create under a Contact-rooted chain still needs a parent', async () => {
  const store = await storeOf({ rootScope: 'contact' });
  await assert.rejects(store.create('note', { title: 'unbound' }, member), (e) => e.code === 'PermissionDenied');
  assert.equal(store.snapshot().tables.note.length, 0);
});
