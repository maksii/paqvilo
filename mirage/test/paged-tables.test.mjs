// @test-kind contract: Paqvilo's own paged record storage (docs/state-storage.md): the runtime behaves the same when every table is paged, and never copies a paged row or table with a cloner that does not know it
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { checkPagedSuites, paged } from './support/paged-suites.mjs';

const areas = {
  'cloud flows': ['flow-triggers', 'flow-runs', 'portal-cloud-flow-hosted'],
  'declarative rules': ['rule-followups', 'dataverse-business-rules'],
  workflows: ['dataverse-workflows', 'classic-workflow-designer-waits'],
  'C# plug-ins': ['classic-workflow-clr', 'plugin-clr-run-as', 'plugin-bulk-target-shape'],
  'outbox and queues': ['outbox', 'outbox-producers', 'connector-approvals-queue'],
};

for (const [area, suites] of Object.entries(areas))
  test(
    `${area}: every table can be paged, and no paged row is copied as plain data`,
    { skip: area === 'C# plug-ins' && CLR_SKIP },
    (t) => checkPagedSuites(t, suites),
  );

test('the guard reports each kind of copy, and not the one of the record-aware cloner', async (t) => {
  const seen = async (kind) => {
    const { code, output, violations } = await paged(t, 'support/paged-copies.mjs', kind);
    assert.equal(code, 0, output);
    return violations.map((violation) => violation.replace(/ at .*/, ''));
  };
  assert.deepEqual(await seen('helper'), []);
  assert.deepEqual(await seen('clone'), ['structuredClone of a paged row']);
  assert.deepEqual(await seen('column'), ['structuredClone of a paged row']);
  assert.deepEqual(await seen('json'), ['JSON copy of a paged row']);
  assert.deepEqual(await seen('table'), ['JSON text of a whole paged table', 'JSON copy of a paged row']);
});

// A worker inherits the preloaded guard. Server logic runs in one with a small heap, which the runtime's modules would fill.
test('the guard leaves the memory of a worker to the worker', async (t) => {
  const { code, output } = await paged(t, 'support/paged-copies.mjs', 'worker');
  assert.equal(code, 0, output);
});
