// @test-kind contract+security: Paqvilo related-expression traversal over declared relationships only, trimmed by the caller's table permissions and never widening reads
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';

const member = { contactId: 'c1', roles: ['Member'] };
function store() {
  return new DataStore({
    state: {
      mappings: {
        item: {
          entitySet: 'items',
          idColumn: 'itemid',
          relationships: {
            details: { entity: 'detail', from: 'itemid', to: 'itemid', many: true },
            groups: {
              entity: 'group',
              from: 'itemid',
              to: 'groupid',
              many: true,
              intersect: { entity: 'edge', from: 'itemid', to: 'groupid' },
            },
          },
        },
        detail: { entitySet: 'details', idColumn: 'detailid' },
        group: { entitySet: 'groups', idColumn: 'groupid' },
        edge: { entitySet: 'edges', idColumn: 'edgeid' },
      },
      tables: {
        item: [
          { itemid: 'own', owner: 'c1' },
          { itemid: 'foreign', owner: 'c2' },
        ],
        detail: [
          { detailid: 'visible', itemid: 'own', owner: 'c1', name: 'Visible' },
          { detailid: 'hidden', itemid: 'own', owner: 'c2', name: 'Hidden' },
          { detailid: 'unrelated', itemid: 'foreign', owner: 'c1', name: 'Unrelated' },
        ],
        group: [
          { groupid: 'visible', owner: 'c1' },
          { groupid: 'hidden', owner: 'c2' },
        ],
        edge: [
          { edgeid: 'e1', itemid: 'own', groupid: 'visible', secret: 'Private edge' },
          { edgeid: 'e2', itemid: 'own', groupid: 'hidden', secret: 'Private edge' },
        ],
      },
      permissions: ['item', 'detail', 'group'].map((entity) => ({
        entity,
        roles: ['Member'],
        operations: ['read'],
        scope: 'contact',
        field: 'owner',
      })),
      settings: { permissionMode: 'enforce' },
    },
  });
}
const related = (data, parent, relationship, column, identity = member) =>
  data.evaluate({ op: 'related', args: ['items', parent, relationship, ...(column ? [column] : [])] }, { identity });

test("related traverses declared direct relationships and trims targets by the caller's permissions", () => {
  const data = store();
  assert.deepEqual(related(data, 'own', 'details'), [data.snapshot().tables.detail[0]]);
  assert.deepEqual(related(data, 'own', 'details', 'name'), ['Visible']);
  assert.deepEqual(related(data, ['own'], 'details', 'name'), [{ parentId: 'own', record: 'Visible' }]);
  assert.deepEqual(related(data, 'own', 'details', 'name', { admin: true }), ['Visible', 'Hidden']);
  assert.throws(
    () => related(data, 'foreign', 'details'),
    (error) => error.code === 'PermissionDenied',
  );
});

test('related uses mapped intersections without granting reads of their private rows', () => {
  const data = store(),
    before = data.snapshot();
  assert.deepEqual(related(data, 'own', 'groups', 'groupid'), ['visible']);
  assert.deepEqual(data.rows('edge', member), []);
  assert.throws(
    () => data.get('edge', 'e1', member),
    (error) => error.code === 'PermissionDenied',
  );
  assert.throws(
    () => data.query('edge', {}, member),
    (error) => error.code === 'PermissionDenied',
  );
  assert.deepEqual(data.snapshot(), before, 'relationship evaluation grants no permissions or mutates state');
});

test('batched related reads keep target order, duplicate parents and visibility without a target scan per parent', () => {
  const data = store();
  data.state.tables.item.push({ itemid: 'other', owner: 'c1' });
  data.state.tables.group.push({ groupid: 'last', owner: 'c1' });
  data.state.tables.edge.unshift(
    { edgeid: 'e3', itemid: 'own', groupid: 'last' },
    { edgeid: 'e4', itemid: 'other', groupid: 'last' },
    { edgeid: 'e5', itemid: 'own', groupid: 'last' },
  );
  data.state.tables.group.push(...Array.from({ length: 128 }, (_, i) => ({ groupid: 'unlinked' + i, owner: 'c1' })));
  let reads = 0;
  const rows = data.rows.bind(data);
  data.rows = (...args) => {
    const allowed = rows(...args);
    if (args[0] !== 'group') return allowed;
    return new Proxy(allowed, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
  };
  const ids = ['own', 'other', 'own'];
  const own = [
    { parentId: 'own', record: 'visible' },
    { parentId: 'own', record: 'last' },
  ];
  assert.deepEqual(related(data, ids, 'groups', 'groupid'), [...own, { parentId: 'other', record: 'last' }, ...own]);
  assert.ok(reads > 0 && reads <= data.state.tables.group.length, `read ${reads} target positions`);
  assert.deepEqual(related(data, ids, 'details', 'name'), Array(2).fill({ parentId: 'own', record: 'Visible' }));
});

test('related rejects unknown relationships even when matching lookup columns exist', () => {
  const data = store();
  for (const identity of [member, { admin: true }]) {
    assert.throws(
      () => related(data, 'own', 'detail', undefined, identity),
      (error) => error.code === 'MissingRelationship' && error.status === 400,
    );
  }
  delete data.state.mappings.item.relationships.details;
  assert.throws(
    () => related(data, 'own', 'details'),
    (error) => error.code === 'MissingRelationship',
  );
});

test('findMany normalizes a match list once and preserves nulls, scalar wrappers and permission trimming', () => {
  const data = store();
  data.state.tables.detail.push(
    { detailid: 'null', owner: 'c1', code: null },
    { detailid: 'text', owner: 'c1', code: 'null' },
    { detailid: 'one', owner: 'c1', code: { value: 1 } },
    { detailid: 'reference', owner: 'c1', code: { id: 'abc' } },
    { detailid: 'excluded', owner: 'c2', code: 'abc' },
  );
  let reads = 0;
  const codes = Array.from({ length: 64 }, (_, i) => ({
    get id() {
      reads++;
      return 'absent' + i;
    },
  }));
  codes.push(null, true, 'ABC', 'abc');
  const matches = data.evaluate(
    { op: 'findMany', args: ['detail', 'detailid'], match: { code: '$codes' } },
    { identity: member, codes },
  );
  assert.deepEqual(matches, ['visible', 'unrelated', 'null', 'one', 'reference']);
  assert.ok(reads > 0 && reads <= codes.length, `the candidate list incurred ${reads} id reads`);
});

test('findMany preserves short-circuit comparisons with values that cannot be converted to text', () => {
  const data = store();
  const find = (codes) =>
    data.evaluate(
      { op: 'findMany', args: ['detail', 'detailid'], match: { owner: '$codes' } },
      { identity: member, codes },
    );
  const invalid = { toString: 'invalid' };
  assert.deepEqual(find(['c1', 'c2', invalid]), ['visible', 'unrelated']);
  assert.throws(() => find([invalid, 'c1']), TypeError);
  data.state.tables.detail[0].owner = invalid;
  assert.deepEqual(find([]), []);
  assert.deepEqual(find([null]), []);
});
