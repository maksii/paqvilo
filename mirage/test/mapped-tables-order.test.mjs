// @test-kind contract: the memo of the mapped tables (Paqvilo's own) answers what a new memo answers, key order included, after a change that moves a table, a column or a member of a column and changes nothing else; the runtime hands this value to readers that list tables and columns in its order.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createMappedTables } from '../lib/dataverse-solution-metadata.mjs';

const text = { dataverseType: 'nvarchar' };
const mappings = () => ({
  widget: {
    logicalName: 'widget',
    fields: {
      name: { ...text, label: 'Name' },
      size: { dataverseType: 'int', columnMetadata: { type: 'integer', labels: [{ lcid: 1033, label: 'Size' }] } },
      note: { ...text },
    },
  },
  gadget: {
    logicalName: 'gadget',
    fields: { name: { ...text }, widgetid: { dataverseType: 'lookup', targets: ['widget', 'gadget'] } },
  },
  declared: { logicalName: 'declared', fields: { name: { ...text } } },
  part: { logicalName: 'part', fields: { name: { ...text } } },
});
// `declared` is a table of the metadata itself; the others are listed after it, by their mapped columns.
const metadata = { entities: { declared: { entity: 'declared', fields: {} } } };
const fresh = (state) => createMappedTables()(metadata, state);
// The value with the order of its tables, columns and members.
const listed = (value) => JSON.stringify(value);
const reversed = (object) => Object.fromEntries(Object.entries(object).reverse());

const MOVES = {
  'a mapping is removed and added again, in the same mappings object': (state) => {
    const { widget } = state.mappings;
    delete state.mappings.widget;
    state.mappings.widget = widget;
  },
  'the mappings object is replaced by one with the same mappings in another order': (state) => {
    state.mappings = reversed(state.mappings);
  },
  'two mappings change places in a new mappings object': (state) => {
    const { widget, gadget, ...rest } = state.mappings;
    state.mappings = { gadget, widget, ...rest };
  },
  'a mapping is replaced by an equal copy with its fields in another order': (state) => {
    const copy = structuredClone(state.mappings.widget);
    state.mappings.widget = { ...copy, fields: reversed(copy.fields) };
  },
  'a mapping is replaced by an equal copy with the members of a field in another order': (state) => {
    const copy = structuredClone(state.mappings.widget);
    copy.fields.name = reversed(copy.fields.name);
    state.mappings.widget = copy;
  },
  'a mapping is replaced by an equal copy with the members of its column metadata in another order': (state) => {
    const copy = structuredClone(state.mappings.widget);
    copy.fields.size.columnMetadata = reversed(copy.fields.size.columnMetadata);
    state.mappings.widget = copy;
  },
};

for (const [name, move] of Object.entries(MOVES))
  test(`the mapped tables follow an order that changes alone: ${name}`, () => {
    const state = { mappings: mappings() },
      mapped = createMappedTables(),
      before = mapped(metadata, state),
      was = listed(before);
    assert.equal(mapped(metadata, state), before, 'an unchanged state keeps the value');
    move(state);
    assert.notEqual(listed(fresh(state)), was, 'the move changes what a new memo answers');
    const after = mapped(metadata, state);
    assert.equal(listed(after), listed(fresh(state)));
    assert.deepEqual(after, fresh(state));
    assert.equal(mapped(metadata, state), after, 'the next read keeps the new value');
    assert.equal(listed(before), was, 'the earlier value stays as it was');
  });

test('the mapped tables keep their value for an equal copy of a mapping in the same order', () => {
  const state = { mappings: mappings() },
    mapped = createMappedTables(),
    value = mapped(metadata, state);
  for (const name of Object.keys(state.mappings)) {
    state.mappings[name] = structuredClone(state.mappings[name]);
    assert.equal(mapped(metadata, state), value, name);
  }
  state.mappings = { ...state.mappings };
  assert.equal(mapped(metadata, state), value, 'a new mappings object with the same mappings in the same order');
  assert.equal(listed(value), listed(fresh(state)));
});

// Inside a tracked transaction the memo compares only the mappings the transaction reached (tracker).
test('the mapped tables follow a mapping that a tracked transaction removes and adds again', async () => {
  const state = emptyState();
  Object.assign(state.mappings, mappings());
  const store = new DataStore({ state });
  const mapped = createMappedTables({ tracker: () => store.stateTracker });
  await store.transact(
    () => {
      const before = mapped(metadata, store.state);
      assert.equal(mapped(metadata, store.state), before, 'an unchanged state keeps the value');
      assert.equal(listed(before), listed(fresh(store.state)));
      const { widget } = store.state.mappings;
      delete store.state.mappings.widget;
      store.state.mappings.widget = widget;
      const after = mapped(metadata, store.state);
      assert.notEqual(listed(after), listed(before));
      assert.equal(listed(after), listed(fresh(store.state)));
      assert.equal(mapped(metadata, store.state), after, 'the next read keeps the new value');
    },
    { tracked: true },
  );
  assert.equal(listed(mapped(metadata, store.state)), listed(fresh(store.state)), 'after the commit');
});
