// @test-kind contract: simulation persistence reads local state without registering runtime services.
import assert from 'node:assert/strict';
import { trackModules } from './module-loading.mjs';
import test from 'node:test';

test('reading a simulation checkpoint does not initialize providers, pack discovery or HTTP policy', async (t) => {
  const loaded = trackModules(t);
  await import('../lib/simulation-persistence.mjs');
  for (const name of [
    'data',
    'row-transaction',
    'dataverse-organization',
    'message-bus',
    'outbox',
    'flow-runs',
    'webapi-policy',
    'preset-registry',
  ])
    assert.ok(!loaded(name), 'persistence loaded ' + name);
});

test('startup and persistence agree on private tables and the standard flow table', async () => {
  const { composeInternalTables, INTERNAL_TABLES, FLOW_RUN_TABLE, isPrivateTable } =
    await import('../lib/organization-tables.mjs');
  const state = { tables: {}, mappings: {} };
  composeInternalTables({ state });
  assert.deepEqual(Object.keys(state.tables), INTERNAL_TABLES);
  assert.deepEqual(Object.keys(state.mappings), INTERNAL_TABLES.filter(isPrivateTable));
  assert.ok(INTERNAL_TABLES.includes(FLOW_RUN_TABLE));
  assert.equal(isPrivateTable(FLOW_RUN_TABLE), false);
  assert.equal(isPrivateTable('constructor'), false);
  for (const [name, mapping] of Object.entries(state.mappings)) {
    assert.equal(mapping.logicalName, name);
    assert.equal(mapping.dataverseOnly, true);
    assert.equal(mapping.entitySet, undefined);
    assert.equal(mapping.fields[mapping.idColumn].dataverseType, 'uniqueidentifier');
  }
});
