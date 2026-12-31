// @test-kind contract: a code component render takes three members of each table mapping from the state and copies no table definition; which members it reads is Paqvilo's own design
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codeComponentMappings, importCodeComponents, renderCodeComponent } from '../lib/code-components.mjs';
import { StateTracker } from '../lib/state-tracking.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

/** Table mappings as the state holds them; `reads` counts every read of a member a code component has no use for. */
function stateMappings(reads) {
  const counted = (mapping, members) => {
    for (const [name, value] of Object.entries(members))
      Object.defineProperty(mapping, name, {
        enumerable: true,
        configurable: true,
        get() {
          reads.push(name);
          return value;
        },
      });
    return mapping;
  };
  const columns = { tst_title: { label: 'Title', dataverseType: 'nvarchar' } };
  return {
    tst_row: counted(
      { logicalName: 'tst_row', entitySet: 'tst_rows', idColumn: 'tst_rowid', nameColumn: 'tst_title' },
      { fields: columns, relationships: { tst_row_owner: { entity: 'tst_owner' } }, fieldMetadata: {} },
    ),
    tst_owner: counted({ entitySet: 'tst_owners', idColumn: 'tst_ownerid' }, { fields: columns }),
    tst_unmapped: counted({ nameColumn: 'tst_name' }, { fields: columns }),
  };
}

test('the mappings of a code component are three members of each table, in the state order, and no column', () => {
  const reads = [];
  const state = stateMappings(reads);
  const mappings = codeComponentMappings(state);
  assert.deepEqual(reads, [], 'no column, relationship or column metadata of any table is read');
  assert.deepEqual(Object.keys(mappings), ['tst_row', 'tst_owner', 'tst_unmapped']);
  assert.deepEqual(mappings, {
    tst_row: { entitySet: 'tst_rows', idColumn: 'tst_rowid', nameColumn: 'tst_title' },
    tst_owner: { entitySet: 'tst_owners', idColumn: 'tst_ownerid', nameColumn: undefined },
    tst_unmapped: { entitySet: undefined, idColumn: undefined, nameColumn: 'tst_name' },
  });
  // A copy of its own: a change of it never reaches the state, and each render gets another one.
  mappings.tst_row.entitySet = 'changed';
  delete mappings.tst_owner;
  assert.equal(state.tst_row.entitySet, 'tst_rows');
  assert.notEqual(codeComponentMappings(state).tst_row, codeComponentMappings(state).tst_row);
  assert.deepEqual(Object.keys(codeComponentMappings(state)), ['tst_row', 'tst_owner', 'tst_unmapped']);
});

test('a state without mappings has none, and a member that is no mapping stays what it is', () => {
  assert.equal(codeComponentMappings(undefined), undefined);
  assert.equal(codeComponentMappings(null), undefined);
  assert.deepEqual(codeComponentMappings({}), {});
  assert.deepEqual(codeComponentMappings({ tst_gone: null, ['__proto__']: { entitySet: 'x' } }), {
    tst_gone: null,
    ['__proto__']: { entitySet: 'x', idColumn: undefined, nameColumn: undefined },
  });
});

test('reading the mappings hands no table out to a running transaction', () => {
  const state = { tables: {}, mappings: stateMappings([]) };
  const tracker = StateTracker.install(state, { clone: structuredClone, equal: isDeepStrictEqual });
  assert.ok(tracker, 'the mappings of the state are tracked');
  try {
    const mappings = codeComponentMappings(state.mappings);
    assert.deepEqual(mappings.tst_row, { entitySet: 'tst_rows', idColumn: 'tst_rowid', nameColumn: 'tst_title' });
    assert.deepEqual([...tracker.reached('mappings')], []);
    // The tracking does see an ordinary read of a member.
    assert.equal(state.mappings.tst_owner.idColumn, 'tst_ownerid');
    assert.deepEqual([...tracker.reached('mappings')], ['tst_owner']);
  } finally {
    tracker.release();
  }
});

test('a dataset control renders the same markup from these members as from a copy of the whole mappings', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-pcf-mappings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const control = path.join(dir, 'Controls', 'tst_Synthetic.Rows');
  await fs.mkdir(control, { recursive: true });
  await fs.writeFile(
    path.join(control, 'ControlManifest.xml'),
    '<manifest><control namespace="Synthetic" constructor="Rows" control-type="standard"><data-set name="rows"/><resources><code path="bundle.js"/></resources><feature-usage><uses-feature name="WebAPI" required="0"/></feature-usage></control></manifest>',
  );
  await fs.writeFile(
    path.join(control, 'ControlManifest.xml.data.xml'),
    '<CustomControl><Name>tst_Synthetic.Rows</Name></CustomControl>',
  );
  await fs.writeFile(
    path.join(control, 'bundle.js'),
    'window.ComponentFramework.registerControl("Synthetic.Rows",class{});',
  );
  const catalog = await importCodeComponents([{ dir }]);
  const id = 'd0000000-0000-4000-8000-000000000001';
  const portal = { observed: { codeComponents: { [id]: 'tst_Synthetic.Rows' } } };
  const metadata = {
    entities: {
      tst_row: {
        primaryNameAttribute: 'tst_other',
        fields: {
          tst_title: { label: 'Title', dataverseType: 'nvarchar' },
          tst_owner: { label: 'Owner', dataverseType: 'lookup', targets: ['tst_owner'] },
        },
      },
      tst_owner: {
        primaryNameAttribute: 'tst_name',
        fields: { tst_name: { label: 'Name', dataverseType: 'nvarchar' } },
      },
    },
    views: [
      {
        id: 'd0000000-0000-4000-8000-000000000002',
        name: 'Visible Rows',
        entity: 'tst_row',
        fields: [
          { name: 'tst_title', width: 200 },
          { name: 'tst_owner', width: 100 },
        ],
        fetchXml:
          '<fetch><entity name="tst_row"><attribute name="tst_title"/><attribute name="tst_owner"/></entity></fetch>',
      },
    ],
  };
  const findings = [];
  const render = (mappings, args = { rows: metadata.views[0].id }) =>
    renderCodeComponent({
      name: id,
      args,
      portal,
      catalog,
      metadata,
      mappings,
      liquidDatasetBinding: 'view',
      diagnostic: (entry) => findings.push(entry.code),
    });
  for (const state of [stateMappings([]), {}, { tst_row: { entitySet: 'tst_rows' } }]) {
    const whole = [render(structuredClone(state)), render(structuredClone(state), { rows: 'missing' })];
    const copied = findings.splice(0);
    assert.deepEqual(
      [render(codeComponentMappings(state)), render(codeComponentMappings(state), { rows: 'missing' })],
      whole,
    );
    assert.deepEqual(findings.splice(0), copied, 'the same findings');
  }
  const html = render(codeComponentMappings(stateMappings([])));
  assert.match(html, /"mappings":\{"tst_row":\{"entitySet":"tst_rows","idColumn":"tst_rowid"\},"tst_owner":/);
  assert.match(html, /"viewId":"d0000000-0000-4000-8000-000000000002"/);
});
