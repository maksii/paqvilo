// @test-kind contract: reading or presenting portal records does not initialize the transaction store.
import assert from 'node:assert/strict';
import { trackModules } from './module-loading.mjs';
import test from 'node:test';

test('source bootstrap, portal forms, queries and record presentation load without the data store', async (t) => {
  const loaded = trackModules(t);
  for (const name of [
    'bootstrap',
    'organization-bootstrap',
    'solution-data',
    'live',
    'native-form-actions',
    'subgrid-actions',
    'dropdown-lookup-rights',
    'sharepoint-document-table',
    'webapi-policy',
    'webapi-handler',
  ])
    await import('../lib/' + name + '.mjs');
  for (const name of ['data', 'row-transaction', 'state-storage']) assert.ok(!loaded(name), 'loaded ' + name);
});

test('record presentation keeps explicit fields, lookup aliases and Liquid metadata distinct', async () => {
  const { normalizeLiveRecord } = await import('../lib/live.mjs');
  const { normalizeMockLiquidRecord } = await import('../lib/mock-records.mjs');
  const { field } = await import('../lib/record-values.mjs');
  const mapping = { idColumn: 'sampleid' };
  const row = { sampleid: { id: 'primary' }, parent: { id: 'related', name: 'Nested' }, 'parent/name': 'Explicit' };
  assert.equal(field(row, '_parent_value'), 'related');
  assert.equal(field({ ...row, _parent_value: null }, '_parent_value'), null);
  assert.equal(field(row, 'parent/name'), 'Explicit');
  assert.equal(field(row, 'parent.name'), undefined);
  assert.equal(field({ ...row, 'parent.name': 'Literal' }, 'parent.name'), 'Literal');
  assert.equal(field({ parent: row.parent }, 'parent/name'), 'Nested');
  for (const normalize of [normalizeLiveRecord, normalizeMockLiquidRecord]) {
    const record = normalize(row, mapping);
    assert.equal(record.id, 'primary');
    assert.deepEqual(Object.keys(record), Object.keys(row));
    assert.equal(normalize(row, mapping, { aggregate: true }).id, undefined);
    assert.equal(normalize({ ...row, id: 'given' }, mapping).id, 'given');
  }
  assert.equal(Object.hasOwn(row, 'id'), false);
});

test('portal and organization bootstrap get fresh state sections in the original order', async () => {
  const { initialState } = await import('../lib/bootstrap.mjs');
  const { initialOrganizationState } = await import('../lib/organization-bootstrap.mjs');
  const { STATE_VERSION } = await import('../lib/state-import.mjs');
  const portal = { records: [], forms: [], lists: [], templates: {}, settings: {} };
  const solutionData = {
    mappings: {},
    diagnostics: [],
    stats: {},
    roots: [],
    tables: {},
    relationships: {},
    schema: {},
  };
  const names = ['version', 'mappings', 'tables', 'permissions', 'plugins', 'presets', 'settings', 'simulator'];
  for (const create of [() => initialState(portal), () => initialOrganizationState({ solutionData }).state]) {
    const one = create();
    const two = create();
    assert.deepEqual(Object.keys(one), names);
    assert.equal(one.version, STATE_VERSION);
    assert.equal(one.settings.permissionMode, 'enforce');
    for (const key of names.slice(1)) assert.notEqual(one[key], two[key], key);
  }
});
