// @test-kind contract: Paqvilo's private row columns (`__sim*`, Mirage scratch that has no native column) stay out of the SDK entities a plug-in step receives and are kept on the row when a step returns its Target
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { runPluginPhase } from '../lib/exported-plugins.mjs';
import { recordToSdkEntity } from '../lib/plugin-clr.mjs';
import { isPrivateRowColumn } from '../lib/plugin-images.mjs';

const TYPE = 'Invented.Plugins.StampExport, Invented.Plugins';
const step = (id, message, stage) => ({
  id,
  enabled: true,
  entity: 'x_export',
  message,
  stage,
  rank: 1,
  mode: 'handler',
  typeName: TYPE,
  filteringAttributes: [],
  unsupported: null,
  configuration: null,
});

async function exportStore(items, seen) {
  const state = emptyState();
  state.mappings.x_export = {
    logicalName: 'x_export',
    entitySet: 'x_exports',
    idColumn: 'x_exportid',
    nameColumn: 'x_name',
    fields: { x_name: { type: 'string' }, x_status: { type: 'integer' } },
  };
  state.tables.x_export = [];
  const store = await new DataStore({ state }).init();
  // A plug-in type handler: it sees the SDK context, as an original assembly would, and sets x_status on its Target.
  const handlers = new Map([
    [
      TYPE,
      ({ context }) => {
        const target = context.InputParameters.Target;
        seen.push({ stage: context.Stage, attributes: Object.keys(target) });
        target.x_status = 2;
      },
    ],
  ]);
  store.setPluginPipeline((event) => runPluginPhase({ ...event, store, items, handlers, diagnostic: () => {} }));
  return store;
}

test('the SDK entity of a row omits its private columns', async () => {
  const store = await exportStore([], []);
  const entity = recordToSdkEntity(store, 'x_export', { x_name: 'A', __simArtifact: { file: 'a.json' } });
  assert.deepEqual(Object.keys(entity.attributes), ['x_name']);
});

test('a private column is recognised in any letter case, as the Web API reserves __sim', async () => {
  const store = await exportStore([], []);
  for (const name of ['__SimArtifact', '__SIMscratch', '__simartifact']) {
    assert.equal(isPrivateRowColumn(name), true, name);
    const entity = recordToSdkEntity(store, 'x_export', { x_name: 'A', [name]: 'x' });
    assert.deepEqual(Object.keys(entity.attributes), ['x_name'], name);
  }
  assert.equal(isPrivateRowColumn('x__sim'), false);
});

for (const stage of [20, 40])
  test(`a Create and an Update carrying a private column pass a stage ${stage} step that returns its Target`, async () => {
    const seen = [];
    const store = await exportStore(
      [
        step('7a5e0000-0000-4000-8000-0000000000c1', 'Create', stage),
        step('7a5e0000-0000-4000-8000-0000000000c2', 'Update', stage),
      ],
      seen,
    );
    const row = await store.create('x_exports', { x_name: 'A', __simArtifact: { file: 'a.json' } }, { admin: true });
    await store.update(
      'x_exports',
      row.x_exportid,
      { x_name: 'B', __simArtifact: { file: 'b.json' } },
      { admin: true },
    );
    const [saved] = store.tableRows('x_export');
    assert.deepEqual(saved.__simArtifact, { file: 'b.json' }, 'the private column is kept on the row');
    assert.equal(saved.x_name, 'B');
    if (stage === 20) assert.equal(saved.x_status, 2, "the step's Target change applies");
    assert.equal(seen.length, 2);
    for (const call of seen) assert.ok(!call.attributes.some((name) => name.startsWith('__sim')), JSON.stringify(call));
  });
