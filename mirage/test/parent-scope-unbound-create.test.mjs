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

/**
 * `levels` permissions of the Parent scope below a root of `scope`; the last one is on note, whose rows name no parent.
 * `opened`: a permission below an inactive one is open by observed.tablePermissionOrphans, not by a recording.
 */
const chain = (scope, levels, opened) => {
  const below = (parent) => ({
    scope: 'parent',
    parentPermissionId: `${parent}-leaf`,
    relationship: { entity: parent, from: `${parent}ref`, to: `${parent}id` },
  });
  const tables = ['folder', ...Array.from({ length: levels - 1 }, (_, index) => `shelf${index + 1}`), 'note'];
  const grant = (entity) => ({
    id: `${entity}-leaf`,
    entity,
    roles: ['Member', 'Visitors'],
    operations: ['read', 'create', 'append', 'appendTo'],
  });
  const permissions = tables.map((entity, index) => ({
    ...grant(entity),
    ...(index ? below(tables[index - 1]) : { scope }),
  }));
  // What the import writes below a permission that is switched off (inactive-parent.mjs).
  if (scope === 'inactive')
    permissions.splice(
      0,
      permissions.length,
      { ...grant('folder'), scope: 'contact', field: 'owner', enabled: false },
      { ...permissions[1], observedOrphanParent: { field: 'folderref', ...(!opened && { recorded: 'everyone' }) } },
      ...permissions.slice(2).map((rule) => ({
        ...rule,
        observedOrphanAncestor: { field: rule.relationship.from, ...(!opened && { recorded: 'signed in' }) },
      })),
    );
  return {
    settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
    mappings: Object.fromEntries(tables.map((name) => [name, { idColumn: `${name}id`, entitySet: `${name}s` }])),
    tables: Object.fromEntries(tables.map((name) => [name, []])),
    permissions,
  };
};
/** The rows of note after a create without a parent. */
const created = async (scope, levels, identity, observed = null, opened = false) => {
  const store = new DataStore({ state: chain(scope, levels, opened) });
  store.setObserved(observed);
  await store.init();
  await store.create('note', { title: 'unbound' }, identity).catch((error) => {
    assert.equal(error.code, 'PermissionDenied', `${scope}, ${levels}: ${error.message}`);
  });
  return store.snapshot().tables.note.length;
};
const visitor = { roles: ['Visitors'] };

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree for each entry, signed-in visitor: how many levels below the top permission a POST without a parent lookup answered 204; directly below an inactive permission for a visitor who is not signed in too
test('a create that names no parent is admitted as many levels below the top permission as recorded', async () => {
  for (const [scope, recorded] of Object.entries({ global: 1, contact: 1, account: 2, self: 2, inactive: 2 }))
    for (let levels = 1; levels <= recorded; levels++)
      assert.equal(await created(scope, levels, member), 1, `${scope}, ${levels} levels`);
  assert.equal(await created('inactive', 1, visitor), 1);
});

// @test-kind security+unproven: a longer chain was not recorded, nor was a visitor who is not signed in below an active permission or two levels below an inactive one; the new row must name a parent there
test('a create that names no parent is refused in a longer chain and without a sign-in', async () => {
  for (const [scope, levels] of Object.entries({ global: 2, contact: 2, account: 3, self: 3, inactive: 3 }))
    assert.equal(await created(scope, levels, member), 0, `${scope}, ${levels} levels`);
  for (const scope of ['global', 'contact', 'account', 'self'])
    assert.equal(await created(scope, 1, visitor), 0, `${scope}, not signed in`);
  assert.equal(await created('inactive', 2, visitor), 0);
  // The setting keeps what it did: a Global root at any level, for every visitor.
  assert.equal(await created('global', 3, member, chainAdmits), 1);
  assert.equal(await created('global', 1, visitor, chainAdmits), 1);
});

// @test-kind contract: observed.tablePermissionOrphans unrestricted opens a chain below an inactive permission that is not recorded; a create without a parent follows it, and parent-required still refuses it
test('a create that names no parent follows the setting that opens a chain below an inactive permission', async () => {
  const required = { parentScopeUnboundCreate: 'parent-required', evidence: 'Invented observation' };
  for (const [levels, identity] of [
    [3, member],
    [1, visitor],
    [2, visitor],
  ]) {
    assert.equal(await created('inactive', levels, identity, null, true), 1, `${levels} levels`);
    assert.equal(await created('inactive', levels, identity, required, true), 0, `${levels} levels`);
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
