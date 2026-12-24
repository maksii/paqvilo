import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createSolutionMetadataOverlay } from '../lib/dataverse-solution-metadata.mjs';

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
