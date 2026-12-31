import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createMappedTables, createSolutionMetadataOverlay } from '../lib/dataverse-solution-metadata.mjs';

// Whether two values are the same heap object; the flag is needed only while the function is compiled.
function v8Identity() {
  v8.setFlagsFromString('--allow-natives-syntax');
  try {
    const same = new Function('a', 'b', 'return %IsSameHeapObject(a, b)');
    same('', '');
    return same;
  } finally {
    v8.setFlagsFromString('--no-allow-natives-syntax');
  }
}

// @test-kind contract: mapped fields remain detached from their source and keep native clone semantics.
test('mapped table projections avoid deep clones for scalar fields but detach structured values', (t) => {
  const project = (fields) => createMappedTables()({}, { mappings: { widget: { fields } } }).entities.widget.fields;
  const scalar = { dataverseType: 'int', label: 'Original', required: false };
  const clone = t.mock.method(globalThis, 'structuredClone');
  const { count } = project({ count: scalar });
  const copies = clone.mock.callCount();
  clone.mock.restore();
  assert.equal(copies, 0);
  scalar.label = 'Edited';
  assert.deepEqual(count, { dataverseType: 'int', name: 'count', label: 'Original', required: false });

  const targets = ['widget'];
  const lookup = { dataverseType: 'lookup', targets, columnMetadata: { targets } };
  const fields = project({ owner: lookup, other: lookup });
  targets.push('extra');
  assert.deepEqual(fields.owner.targets, ['widget']);
  assert.equal(fields.owner.columnMetadata.targets, fields.owner.targets);
  assert.notEqual(fields.other.targets, fields.owner.targets);
  const hidden = Symbol('hidden');
  assert.equal(Object.hasOwn(project({ x: { ...scalar, [hidden]: true } }).x, hidden), false);
  for (const invalid of [() => {}, hidden])
    assert.throws(() => project({ x: { ...scalar, invalid } }), { name: 'DataCloneError' });
});

// @test-kind contract: an unchanged Solution snapshot is compared without serializing its text components again.
test('large component XML is not serialized again for unchanged record-field lookups', (t) => {
  const formId = 'ce2c038d-6679-4a77-8e49-9f9de6e539bf';
  const xml = `<form><tabs>${'<!-- invented form payload -->'.repeat(40_000)}</tabs></form>`;
  const base = {
    forms: [{ id: formId, entity: 'new_item', name: 'Original', xml }],
    views: [],
    entities: {},
    modelDrivenApps: [],
  };
  const state = {
    tables: {
      systemform: [{ formid: formId, name: 'Original', formxml: xml, versionnumber: 1, settings: { label: 'First' } }],
    },
    dataverse: { sourceSolutionComponents: { baseline: { [`systemform/${formId}`]: {} } } },
  };
  const overlay = createSolutionMetadataOverlay();
  const first = overlay(base, state);
  const stringify = JSON.stringify;
  let serializedBytes = 0;
  const mock = t.mock.method(JSON, 'stringify', (...args) => {
    const result = stringify(...args);
    serializedBytes += result?.length ?? 0;
    return result;
  });
  for (let index = 0; index < 100; index++) assert.equal(overlay(base, state), first);
  mock.mock.restore();
  assert.ok(serializedBytes < 100_000, `Unchanged metadata lookups serialized ${serializedBytes} bytes.`);
  assert.equal(
    overlay(base, structuredClone(state)),
    first,
    'Equivalent transaction snapshots reuse the effective metadata.',
  );
  const row = state.tables.systemform[0];
  row.name = 'Changed directly';
  const renamed = overlay(base, state);
  assert.notEqual(renamed, first);
  assert.equal(renamed.forms[0].name, 'Changed directly');
  assert.equal(row.versionnumber, 1, 'Invalidation does not depend on a row-version increment.');
  row.formxml = '<form><tabs><tab name="changed" /></tabs></form>';
  const changedXml = overlay(base, state);
  assert.equal(changedXml.forms[0].xml, row.formxml);
  row.settings.label = 'Nested direct edit';
  const nestedEdit = overlay(base, state);
  assert.notEqual(nestedEdit, changedXml, 'In-place structured metadata edits also invalidate the cache.');
  row.settings = stringify(row.settings);
  assert.notEqual(
    overlay(base, state),
    nestedEdit,
    'A structured value and an equivalent JSON string are different metadata.',
  );
  state.tables.systemform = [];
  assert.deepEqual(overlay(base, state).forms, [], 'Source tombstones still remove effective components.');
  assert.equal(base.forms[0].name, 'Original');
  assert.equal(base.forms[0].xml, xml, 'Source metadata remains immutable.');
});

// @test-kind tooling: string identity is not observable in JavaScript, so this asks V8 which copies the catalogue compares.
test('a cloned row is compared by its text once; the next comparison finds the same string', (t) => {
  const sameCopy = v8Identity();
  const id = 'ce2c038d-6679-4a77-8e49-9f9de6e539bf';
  const xml = `<form>${'<!-- invented -->'.repeat(100)}</form>`;
  const base = {
    forms: [{ id, entity: 'new_item', name: 'Original', xml }],
    views: [],
    entities: {},
    modelDrivenApps: [],
  };
  // Every call is a state of its own whose strings are equal to the others, as a transaction clones them.
  const state = () => ({
    tables: { systemform: [{ formid: id, name: 'Original', formxml: Buffer.from(xml).toString(), versionnumber: 1 }] },
    dataverse: { sourceSolutionComponents: { baseline: { [`systemform/${id}`]: {} } } },
  });
  const overlay = createSolutionMetadataOverlay();
  const first = overlay(base, state());
  const compared = [];
  const is = Object.is;
  const mock = t.mock.method(Object, 'is', (left, right) => {
    if (left === xml && right === xml) compared.push(sameCopy(left, right));
    return is(left, right);
  });
  const clone = state();
  const answers = [overlay(base, clone), overlay(base, clone)];
  mock.mock.restore();
  assert.deepEqual(compared, [false, true]);
  assert.ok(answers.every((answer) => answer === first));
});

// @test-kind contract: a metadata check inside a transaction only compares the form, view and mapping rows, so the transaction keeps no copy of their tables.
test('a metadata check in a transaction does not take the tables of forms and views', async (t) => {
  const formid = 'ce2c038d-6679-4a77-8e49-9f9de6e539bf';
  const savedqueryid = 'ce2c038d-6679-4a77-8e49-9f9de6e539c0';
  const base = {
    forms: [{ id: formid, entity: 'new_item', name: 'Form', xml: '<form/>' }],
    views: [{ id: savedqueryid, entity: 'new_item', name: 'View', fetchXml: '<fetch/>', layoutXml: '<grid/>' }],
    entities: {},
    modelDrivenApps: [],
  };
  const state = emptyState();
  state.tables.systemform = [{ formid, name: 'Changed form', formxml: '<form/>' }];
  state.tables.savedquery = [{ savedqueryid, name: 'Changed view', fetchxml: '<fetch/>', layoutxml: '<grid/>' }];
  const baseline = { [`systemform/${formid}`]: {}, [`savedquery/${savedqueryid}`]: {} };
  state.dataverse = { ...state.dataverse, sourceSolutionComponents: { baseline } };
  const store = new DataStore({ state });
  const copies = [];
  t.mock.method(DataStore.prototype, 'countBackupCopy', (kind) => copies.push(kind));
  const overlay = createSolutionMetadataOverlay();
  const read = (change) => store.transact(change, { tracked: true });
  await read(() => {
    const effective = overlay(base, store.state);
    assert.deepEqual([effective.forms[0].name, effective.views[0].name], ['Changed form', 'Changed view']);
    assert.equal(overlay(base, store.state), effective, 'the comparison of an unchanged state');
  });
  assert.deepEqual(copies, []);
  // A plain read of a table takes it.
  await read(() => assert.equal(store.state.tables.systemform.length, 1));
  assert.notDeepEqual(copies, []);
});

// @test-kind contract: the memo of the mapped tables keeps its value only while every field of every mapping reads as it did, and answers what a new memo answers after any change of a field, in place or not.
test('the mapped tables memo follows every change of a mapping field and keeps its value without one', async () => {
  const text = { dataverseType: 'nvarchar' };
  const fixture = () => ({
    mappings: {
      widget: { fields: { name: { ...text, label: 'Name' }, size: { dataverseType: 'int' }, note: { ...text } } },
      gadget: { fields: { name: { ...text }, widgetid: { dataverseType: 'lookup', targets: ['widget'] } } },
      declared: { fields: { name: { ...text } } },
      bare: {},
    },
  });
  // `declared` is a table of the metadata itself: its mapping is compared by identity or content, not field by field.
  const metadata = { entities: { declared: { entity: 'declared', fields: {} } } };
  const fresh = (state) => createMappedTables()(metadata, state);
  const changes = {
    'a field is added': ({ widget }) => (widget.fields.colour = { ...text }),
    'a field is removed': ({ widget }) => delete widget.fields.note,
    'a field is replaced by an equal object with another label': ({ widget }) =>
      (widget.fields.name = { ...widget.fields.name, label: 'Title' }),
    'a member of a field changes in place': ({ widget }) => (widget.fields.size.dataverseType = 'decimal'),
    'a member is added to a field in place': ({ widget }) => (widget.fields.size.label = 'Size'),
    'a member is removed from a field in place': ({ widget }) => delete widget.fields.name.label,
    'fields change their order': ({ widget }) => {
      const { name, ...rest } = widget.fields;
      widget.fields = { ...rest, name };
    },
    'the members of a field change their order': ({ widget }) => {
      const { dataverseType, label } = widget.fields.name;
      for (const key of Object.keys(widget.fields.name)) delete widget.fields.name[key];
      Object.assign(widget.fields.name, { label, dataverseType });
    },
    'a field stops being an object': ({ gadget }) => (gadget.fields.widgetid = null),
    'the fields of a mapping are replaced': ({ gadget }) => (gadget.fields = { code: { ...text } }),
    'the fields of a mapping are removed': ({ gadget }) => delete gadget.fields,
    'a mapping gets its first fields': ({ bare }) => (bare.fields = { name: { ...text } }),
    'a mapping is added': (mappings) => (mappings.extra = { fields: { name: { ...text } } }),
    'a mapping is removed': (mappings) => delete mappings.gadget,
    'a mapping is replaced by a copy with another field': (mappings) =>
      (mappings.widget = { fields: { ...structuredClone(mappings.widget.fields), extra: { ...text } } }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const state = fixture(),
      mapped = createMappedTables(),
      before = mapped(metadata, state),
      listed = JSON.stringify(before);
    assert.equal(mapped(metadata, state), before, `${name}: an unchanged state keeps the value`);
    change(state.mappings);
    const after = mapped(metadata, state);
    assert.notEqual(after, before, `${name}: the change ends the value`);
    assert.deepEqual(after, fresh(state), `${name}: the memo answers what a new memo answers`);
    assert.deepEqual(Object.keys(after.entities), Object.keys(fresh(state).entities), `${name}: in the same order`);
    for (const [table, entity] of Object.entries(fresh(state).entities))
      assert.deepEqual(Object.keys(after.entities[table].fields ?? {}), Object.keys(entity.fields ?? {}), name);
    assert.equal(mapped(metadata, state), after, `${name}: the next read keeps the new value`);
    assert.equal(JSON.stringify(before), listed, `${name}: the earlier value stays as it was`);
  }

  // What changes nothing the mapped tables read keeps the value: an equal copy of a mapping (a transaction's private
  // working copy), a member of the mapping beside its fields, and a field of a table the metadata declares.
  const state = fixture(),
    mapped = createMappedTables(),
    value = mapped(metadata, state);
  state.mappings.widget = structuredClone(state.mappings.widget);
  assert.equal(mapped(metadata, state), value, 'an equal copy of a mapping');
  state.mappings.widget.entitySet = 'widgets';
  assert.equal(mapped(metadata, state), value, 'a member beside the fields');
  state.mappings.declared.fields.name.label = 'Declared';
  assert.equal(mapped(metadata, state), value, 'a field of a declared table, changed in place');
  // The copy took the place of the recorded mapping: a change of the copy's own field is seen.
  state.mappings.widget.fields.size.dataverseType = 'money';
  assert.deepEqual(mapped(metadata, state), fresh(state));
  assert.equal(mapped(metadata, state).entities.widget.fields.size.dataverseType, 'money');
});
