// @test-kind observation: one hosted capture (signed in, portal Web API collection read of a table where the user held a Global read grant and, through inherited child-permission roles, Parent paths of three lookups): 501 0x8006088a "$filter clauses with more than 1 nested lookup are not supported."; reproduced only with observed.odataGlobalGrantParentPaths nested-lookup-error
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileODataPermissionQuery } from '../lib/odata-permission-query.mjs';

const actor = { contactId: '00000000-0000-0000-0000-000000000abc', roleIds: ['ra'], roleSource: 'memberships' };
const source = '<fetch><entity name="note"><attribute name="noteid"/></entity></fetch>';
// note -> section -> document -> record: `hops` lookups from the note to a Contact-scoped root.
function chain(hops) {
  const tables = ['record', 'document', 'section'].slice(3 - hops);
  const root = { id: 'root', entity: tables[0], scope: 'contact', field: 'holderid', roleIds: ['ra'] };
  const all = [root];
  for (const entity of [...tables.slice(1), 'note']) {
    const parent = all.at(-1);
    all.push({
      id: 'p-' + entity,
      entity,
      scope: 'parent',
      parentPermissionId: parent.id,
      roleIds: ['ra'],
      relationship: { entity: parent.entity, from: parent.entity + 'ref', to: parent.entity + 'id' },
    });
  }
  return all;
}
const globalRead = { id: 'global-note', entity: 'note', scope: 'global', roleIds: ['ra'] };
const observed = 'nested-lookup-error';
const run = (permissions, globalGrantParentPaths = observed) =>
  compileODataPermissionQuery(source, { permissions, identity: actor, globalGrantParentPaths });

test('observed nested-lookup-error: a Global note grant with an inherited Parent path of three lookups answers the 501', () => {
  assert.throws(
    () => run([...chain(3), globalRead]),
    (e) => e.status === 501 && e.details.innerCode === '0x8006088a',
  );
});

test('observed nested-lookup-error: a Global grant with a Parent path of two lookups stays an unfiltered read', () => {
  const result = run([...chain(2), globalRead]);
  assert.equal(result.permissionLinkCount, 0);
  assert.equal(result.globalPermissionGranted, true);
});

test('observed nested-lookup-error: a Global grant alone, or an administrator, binds nothing', () => {
  assert.equal(run([globalRead]).permissionLinkCount, 0);
  assert.equal(
    compileODataPermissionQuery(source, {
      permissions: [...chain(3), globalRead],
      identity: { ...actor, admin: true },
      globalGrantParentPaths: observed,
    }).permissionLinkCount,
    0,
  );
});

// @test-kind unproven: without the observed setting a Global read grant keeps the origin behaviour: the read is unfiltered and no other grant of the user is bound
test('by default a Global grant reads unfiltered whatever Parent paths the user also holds', () => {
  for (const setting of [null, 'unbound']) {
    const result = run([...chain(3), globalRead], setting);
    assert.equal(result.permissionLinkCount, 0);
    assert.equal(result.globalPermissionGranted, true);
  }
});

// @test-kind unproven: only the nested-lookup 501 is evidenced under a Global grant; a lookup path beneath an N:N intersect (the 400 without a Global grant) is not refused under it, and mixed failure kinds are not refused as unqualified order
test('observed nested-lookup-error raises no lookup-under-intersect 400 and no mixed-kind refusal under a Global grant', () => {
  // note -lookup-> folder -N:N-> person (Contact scope): a lookup beneath an intersect.
  const person = { id: 'person', entity: 'person', scope: 'contact', field: 'holderid', roleIds: ['ra'] };
  const folder = {
    id: 'p-folder',
    entity: 'folder',
    scope: 'parent',
    parentPermissionId: person.id,
    roleIds: ['ra'],
    relationship: {
      entity: 'person',
      from: 'folderid',
      to: 'personid',
      intersect: { entity: 'folder_person', from: 'folderid', to: 'personid' },
    },
  };
  const note = {
    id: 'p-note-folder',
    entity: 'note',
    scope: 'parent',
    parentPermissionId: folder.id,
    roleIds: ['ra'],
    relationship: { entity: 'folder', from: 'folderref', to: 'folderid' },
  };
  const intersectPath = [person, folder, note];
  assert.throws(
    () => run(intersectPath),
    (e) => e.status === 400 && e.details.innerCode === '0x80040216',
  );
  assert.equal(run([...intersectPath, globalRead]).permissionLinkCount, 0);
  assert.throws(
    () => run([...chain(3), ...intersectPath, globalRead]),
    (e) => e.status === 501 && e.details.innerCode === '0x8006088a',
  );
});
