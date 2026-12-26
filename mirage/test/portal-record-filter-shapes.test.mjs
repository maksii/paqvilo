// @test-kind observation: the record filters four hosted sites generated for permissions below other permissions and over many-to-many relationships (hosted-f1 enhanced-snapshot-dev-*, 2026-11-26; list-bg-enhanced filters-a and filters-b, 2026-12-25, two runs with the same branches)
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordFilterFetchXml, scopeBranch } from '../lib/portal-record-filters.mjs';
import { recordFilterAdmits } from '../lib/record-filter.mjs';

// Invented: orders of an account, items of an order, notes of an item, and tags linked many-to-many to items and contacts.
const VISITOR = { user: 'u1', contact: 'c1', account: 'a1' };
const tables = {
  powerpagesusermapping: [
    { contact: 'c1', systemuser: 'u1', parentcustomerid: 'a1' },
    { contact: 'c2', systemuser: 'u2', parentcustomerid: 'a2' },
  ],
  contact: [{ contactid: 'c1' }, { contactid: 'c2' }],
  account: [{ accountid: 'a1' }, { accountid: 'a2' }],
  x_order: [
    { x_orderid: 'o1', x_account: 'a1', x_contact: 'c1' },
    { x_orderid: 'o2', x_account: 'a2', x_contact: 'c2' },
  ],
  x_item: [
    { x_itemid: 'i1', x_order: 'o1' },
    { x_itemid: 'i2', x_order: 'o2' },
    { x_itemid: 'i3', x_order: null },
  ],
  x_note: [
    { x_noteid: 'n1', x_item: 'i1' },
    { x_noteid: 'n2', x_item: 'i2' },
    { x_noteid: 'n3', x_item: 'i3' },
    { x_noteid: 'n4', x_item: null },
  ],
  x_tag: [{ x_tagid: 't1' }, { x_tagid: 't2' }, { x_tagid: 't3' }],
  x_item_tag: [
    { x_itemid: 'i1', x_tagid: 't1' },
    { x_itemid: 'i2', x_tagid: 't2' },
  ],
  x_contact_tag: [
    { contactid: 'c1', x_tagid: 't1' },
    { contactid: 'c2', x_tagid: 't2' },
  ],
  x_account_tag: [{ accountid: 'a1', x_tagid: 't1' }],
};
const store = { tableRows: (name) => tables[name] ?? [], resolveMapping: () => ({ fields: {} }) };
const lookup = (entity, column) => ({ entity, from: column, to: `${entity}id` });
const manyToMany = (entity, own, intersect) => ({
  entity,
  from: own,
  to: `${entity}id`,
  intersect: { entity: intersect, from: own, to: `${entity}id` },
});

const rules = [
  { id: 'order-account', scope: 'account', field: 'x_account' },
  { id: 'order-contact', scope: 'contact', field: 'x_contact' },
  { id: 'order-all', scope: 'global' },
  { id: 'item', scope: 'parent', parentPermissionId: 'order-account', relationship: lookup('x_order', 'x_order') },
  { id: 'item-all', scope: 'parent', parentPermissionId: 'order-all', relationship: lookup('x_order', 'x_order') },
  { id: 'note', scope: 'parent', parentPermissionId: 'item', relationship: lookup('x_item', 'x_item') },
  { id: 'note-all', scope: 'parent', parentPermissionId: 'item-all', relationship: lookup('x_item', 'x_item') },
  {
    id: 'tag',
    scope: 'parent',
    parentPermissionId: 'item',
    relationship: manyToMany('x_item', 'x_tagid', 'x_item_tag'),
  },
  {
    id: 'tag-all',
    scope: 'parent',
    parentPermissionId: 'item-global',
    relationship: manyToMany('x_item', 'x_tagid', 'x_item_tag'),
  },
  { id: 'item-global', scope: 'global' },
  { id: 'tag-contact', scope: 'contact', identityRelationship: manyToMany('contact', 'x_tagid', 'x_contact_tag') },
  { id: 'tag-account', scope: 'account', identityRelationship: manyToMany('account', 'x_tagid', 'x_account_tag') },
  { id: 'reverse', scope: 'contact', identityRelationship: { entity: 'contact', from: 'x_tagid', to: 'x_tag' } },
  { id: 'orphan', scope: 'parent', parentPermissionId: 'gone', relationship: lookup('x_order', 'x_order') },
];
const byRule = new Map(rules.map((rule) => [rule.id, rule]));
const context = { byRule, store, activity: () => false, mappingOf: (name) => ({ idColumn: `${name}id` }) };
const branchOf = (rule, logical) => scopeBranch(byRule.get(rule), logical, context).branch;
const reached = (rule, logical, userId = VISITOR.user) => {
  const { global, branch } = scopeBranch(byRule.get(rule), logical, context);
  const xml = recordFilterFetchXml(logical, { global, branches: new Set([branch]) });
  return tables[logical]
    .filter((row) => recordFilterAdmits(xml, { store, userId, logical }, row))
    .map((row) => row[`${logical}id`]);
};

const USER = '<filter><condition attribute="systemuser" operator="eq-userid" /></filter>';
const mapped = (from, to) =>
  `<link-entity name="powerpagesusermapping" from="${from}" to="${to}" link-type="inner">${USER}</link-entity>`;
const ACCOUNT = (type) =>
  `<link-entity name="account" from="accountid" to="x_account" link-type="${type}">${mapped('parentcustomerid', 'accountid')}</link-entity>`;

test('only the outermost link of a branch is an any link, whatever its depth', () => {
  const order = (type) =>
    `<link-entity name="x_order" from="x_orderid" to="x_order" link-type="${type}">${ACCOUNT('inner')}</link-entity>`;
  assert.equal(branchOf('order-account', 'x_order'), ACCOUNT('any'));
  assert.equal(branchOf('item', 'x_item'), order('any'));
  assert.equal(
    branchOf('note', 'x_note'),
    `<link-entity name="x_item" from="x_itemid" to="x_item" link-type="any">${order('inner')}</link-entity>`,
  );
});

test('a Global permission above leaves its link empty', () => {
  assert.equal(
    branchOf('item-all', 'x_item'),
    '<link-entity name="x_order" from="x_orderid" to="x_order" link-type="any" />',
  );
  assert.equal(
    branchOf('note-all', 'x_note'),
    '<link-entity name="x_item" from="x_itemid" to="x_item" link-type="any"><link-entity name="x_order" from="x_orderid" to="x_order" link-type="inner" /></link-entity>',
  );
});

test('a many-to-many relationship goes through its intersect table', () => {
  const through = (intersect, body) =>
    `<link-entity name="${intersect}" from="x_tagid" to="x_tagid" link-type="any" visible="false" intersect="true">${body}</link-entity>`;
  assert.equal(
    branchOf('tag-contact', 'x_tag'),
    through(
      'x_contact_tag',
      `<link-entity name="contact" from="contactid" to="contactid" link-type="inner">${mapped('contact', 'contactid')}</link-entity>`,
    ),
  );
  assert.equal(
    branchOf('tag-account', 'x_tag'),
    through(
      'x_account_tag',
      `<link-entity name="account" from="accountid" to="accountid" link-type="inner">${mapped('parentcustomerid', 'accountid')}</link-entity>`,
    ),
  );
  assert.equal(
    branchOf('tag-all', 'x_tag'),
    through('x_item_tag', '<link-entity name="x_item" from="x_itemid" to="x_itemid" link-type="inner" />'),
  );
  assert.equal(
    branchOf('tag', 'x_tag'),
    through(
      'x_item_tag',
      `<link-entity name="x_item" from="x_itemid" to="x_itemid" link-type="inner"><link-entity name="x_order" from="x_orderid" to="x_order" link-type="inner">${ACCOUNT('inner')}</link-entity></link-entity>`,
    ),
  );
});

// @test-kind security: a generated record filter reaches the visitor's own rows through any number of links, and no row of another contact or account, no row without a parent and no row for a caller without a mapping
test('a record filter reaches no row outside the permission it was generated from', () => {
  assert.deepEqual(reached('order-account', 'x_order'), ['o1']);
  assert.deepEqual(reached('order-contact', 'x_order'), ['o1']);
  assert.deepEqual(reached('item', 'x_item'), ['i1']);
  assert.deepEqual(reached('note', 'x_note'), ['n1']);
  assert.deepEqual(reached('tag', 'x_tag'), ['t1'], 'the tag of an item of the own account');
  assert.deepEqual(
    reached('tag-contact', 'x_tag'),
    ['t1'],
    'not the tag of another contact over the same intersect table',
  );
  assert.deepEqual(reached('tag-contact', 'x_tag', 'u2'), ['t2']);
  assert.deepEqual(reached('tag-account', 'x_tag'), ['t1']);
  assert.deepEqual(reached('item-all', 'x_item'), ['i1', 'i2'], 'a Global permission above still needs a parent row');
  assert.deepEqual(reached('note-all', 'x_note'), ['n1', 'n2']);
  assert.deepEqual(reached('tag-all', 'x_tag'), ['t1', 't2'], 'a tag without a link row stays out');
  for (const [rule, logical] of [
    ['note', 'x_note'],
    ['tag', 'x_tag'],
    ['tag-contact', 'x_tag'],
    ['tag-account', 'x_tag'],
  ])
    for (const caller of [null, 'u3']) assert.deepEqual(reached(rule, logical, caller), [], `${rule} ${caller}`);
});

// @test-kind security: a scope whose hosted link is not recorded, and a parent permission that is missing, off or its own ancestor, admit nothing
test('a scope without a recorded link, a missing parent and a loop reach nothing', () => {
  assert.deepEqual(reached('reverse', 'x_tag'), []);
  assert.deepEqual(reached('orphan', 'x_item'), [], 'also the answer for a parent permission that is turned off');
  const loop = [
    { id: 'p1', scope: 'parent', parentPermissionId: 'p2', relationship: lookup('x_item', 'x_item') },
    { id: 'p2', scope: 'parent', parentPermissionId: 'p1', relationship: lookup('x_item', 'x_item') },
  ];
  const { branch } = scopeBranch(loop[0], 'x_note', {
    ...context,
    byRule: new Map(loop.map((rule) => [rule.id, rule])),
  });
  const xml = recordFilterFetchXml('x_note', { branches: new Set([branch]) });
  for (const row of tables.x_note)
    assert.equal(recordFilterAdmits(xml, { store, userId: VISITOR.user, logical: 'x_note' }, row), false);
});
