// @test-kind security: a record filter with a part that cannot be evaluated never admits a row because of that part
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordFilterAdmits } from '../lib/record-filter.mjs';

const id = (n) => `10000000-0000-4000-8000-00000000000${n}`;
const BLOCKED = { x_orderid: id(1), x_name: 'blocked', x_region: 'north' };
const FREE = { x_orderid: id(2), x_name: 'free', x_region: 'south' };
const tables = {
  x_order: [BLOCKED, FREE],
  x_block: [{ x_blockid: id(3), x_name: 'block', x_orderid: { id: id(1), logical_name: 'x_order' } }],
};
const store = {
  state: { mappings: { x_order: { logicalName: 'x_order' }, x_block: { logicalName: 'x_block' } }, tables },
  tableRows: (name) => tables[name] ?? [],
  fieldDefinitions: () => ({}),
  querySettings: () => ({}),
};
const admits = (body, row) =>
  recordFilterAdmits(`<fetch><entity name="x_order">${body}</entity></fetch>`, { store, logical: 'x_order' }, row);
const both = (body) => [admits(body, BLOCKED), admits(body, FREE)];
const filter = (body, type = 'and') => `<filter type="${type}">${body}</filter>`;
const condition = (attribute, operator, value = 'block') =>
  `<condition attribute="${attribute}" operator="${operator}" value="${value}"/>`;
const link = (type, body) =>
  `<link-entity name="x_block" from="x_orderid" to="x_orderid" link-type="${type}">${body}</link-entity>`;
const UNSUPPORTED = condition('x_name', 'not-an-operator');

test('any and not any with a known operator answer the opposite of each other', () => {
  const named = (name) => filter(condition('x_name', 'eq', name));
  assert.deepEqual(both(filter(link('any', named('block')))), [true, false]);
  assert.deepEqual(both(filter(link('not any', named('block')))), [false, true]);
  assert.deepEqual(both(filter(link('any', named('other')))), [false, false]);
  assert.deepEqual(both(filter(link('not any', named('other')))), [true, true]);
});

test('not any over a joined row it cannot test admits nothing; without a joined row it holds', () => {
  for (const [name, body] of [
    ['an unknown operator', filter(UNSUPPORTED)],
    ['a condition without an operator', filter('<condition attribute="x_name"/>')],
    ['an unknown filter type', filter(condition('x_name', 'eq'), 'xor')],
    ['an unknown element', filter('<x_unknown/>')],
    ['an unknown element beside the filter', '<x_unknown/>'],
    ['an unknown link type', link('sideways', '')],
    ['an incomplete link', '<link-entity name="x_block" link-type="any"/>'],
    ['an unknown operator in a nested not any', filter(link('not any', filter(UNSUPPORTED)))],
    ['a type code the table does not have', filter(condition('activitytypecode', 'eq', '4212'))],
    ['an activity type operator that is not supported', filter(condition('activitytypecode', 'like', '42'))],
  ]) {
    assert.deepEqual(both(filter(link('not any', body))), [false, true], name);
    assert.deepEqual(both(filter(link('any', body))), [false, false], name);
  }
});

test('an unknown part decides only the branch it is in', () => {
  const south = condition('x_region', 'eq', 'south');
  assert.deepEqual(both(filter(UNSUPPORTED + south, 'or')), [false, true]);
  assert.deepEqual(both(filter(south + UNSUPPORTED, 'or')), [false, true]);
  assert.deepEqual(both(filter(UNSUPPORTED + south)), [false, false]);
  assert.deepEqual(both(filter(UNSUPPORTED)), [false, false]);
  // The definite false of the other condition settles the joined row, so not any holds.
  assert.deepEqual(both(filter(link('not any', filter(UNSUPPORTED + condition('x_name', 'eq', 'other'))))), [
    true,
    true,
  ]);
  assert.deepEqual(both(filter(link('not any', filter(UNSUPPORTED + condition('x_name', 'eq'), 'or')))), [false, true]);
});

test('empty and generated filters keep admitting; a filter that does not parse admits nothing', () => {
  assert.deepEqual(both(''), [true, true]);
  assert.deepEqual(both('<filter type="or"/>'), [true, true]);
  assert.equal(recordFilterAdmits('<fetch><entity', { store, logical: 'x_order' }, FREE), false);
  assert.equal(
    recordFilterAdmits('<fetch><entity name="x_other"/></fetch>', { store, logical: 'x_order' }, FREE),
    false,
  );
});
