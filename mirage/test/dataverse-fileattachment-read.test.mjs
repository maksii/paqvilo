// @test-kind observation: live cov8-writes/1797664601445 writes.r8-chunked-upload-multi-chunk-206.attachment (Retrieve of a fileattachment) and its .out-of-order.attachment (a null key), on an invented table
// The platform's fileattachment table has an entity set but no Retrieve processor; a key that is no GUID is refused first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { lacksReadProcessor } from '../lib/dataverse-standard.mjs';

const ITEM = '6e000000-0000-4000-8000-000000000001';

test('a fileattachment read by its id is MessageProcessor.Empty; one by a null key is a query syntax fault', async (t) => {
  const host = await contractModuleFixture(t, {
    extension: { name: 'invented-none', install() {} },
    mappings: {
      sample: {
        logicalName: 'sample',
        entitySet: 'samples',
        idColumn: 'sampleid',
        nameColumn: 'name',
        fields: { name: { type: 'string' }, attachment: { dataverseType: 'file', MaxSizeInKB: 64 } },
      },
      // The mapping the store infers for the platform table from a file column relationship.
      fileattachment: {
        logicalName: 'fileattachment',
        entitySet: 'fileattachments',
        idColumn: 'fileattachmentid',
        inferred: true,
        fields: {},
      },
    },
    tables: { sample: [{ sampleid: ITEM, name: 'kept' }] },
  });
  assert.equal(lacksReadProcessor('fileattachment', 'Retrieve'), true);
  assert.equal(lacksReadProcessor('fileattachment', 'RetrieveMultiple'), false, 'no recording reads the collection');
  const byId = await host.request('GET', `/fileattachments(${ITEM})`);
  assert.equal(byId.status, 400);
  assert.deepEqual((await byId.json()).error, {
    code: '0x80040800',
    message:
      "The 'Retrieve' method does not support entities of type 'fileattachment'. MessageProcessorCache returned MessageProcessor.Empty. ",
  });
  const byNull = await host.request('GET', '/fileattachments(null)');
  assert.equal(byNull.status, 400);
  assert.deepEqual((await byNull.json()).error, {
    code: '0x80060888',
    message: 'Bad Request - Error in query syntax.',
  });
});
