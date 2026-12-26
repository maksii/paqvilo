// @test-kind observation: live cov5-writes/1797648510646 writes.r5-annotation-*, writes.r5-upsert-key-if-none-match, writes.r5-prefer-escaped-quote-on-write, on an invented table
// Note block answers, a create-only upsert by alternate key and an escaped quote in a write's Prefer header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const ITEM = '6a000000-0000-4000-8000-000000000001';
const NOTE = '6a000000-0000-4000-8000-000000000002';

const fixture = (t) =>
  contractModuleFixture(t, {
    extension: { name: 'invented-none', install() {} },
    mappings: {
      sample: {
        logicalName: 'sample',
        entitySet: 'samples',
        idColumn: 'sampleid',
        nameColumn: 'name',
        fields: { code: { type: 'string' }, name: { type: 'string' } },
        alternateKeys: [{ name: 'sample_code', attributes: ['code'] }],
      },
    },
    tables: { sample: [{ sampleid: ITEM, code: 'kept', name: 'kept' }] },
  });

test('a create-only upsert by alternate key does not create the row it names', async (t) => {
  const host = await fixture(t);
  const response = await host.request('PATCH', "/samples(code='absent')", { name: 'new' }, { 'if-none-match': '*' });
  assert.equal(response.status, 404);
  assert.deepEqual((await response.json()).error, {
    code: '0x80060891',
    message: 'A record with the specified key values does not exist in sample entity',
  });
  assert.equal(host.store.state.tables.sample.length, 1);
});

test('an escaped quote in a write preference fails the service with an empty page and leaves the row', async (t) => {
  const host = await fixture(t);
  const response = await host.request(
    'PATCH',
    `/samples(${ITEM})`,
    { name: 'changed' },
    { prefer: 'return=\\"representation\\"' },
  );
  assert.equal(response.status, 500);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('odata-version'), null);
  assert.equal(host.store.state.tables.sample[0].name, 'kept');
});

test('a note created without a document has size 0 and no blocks to download', async (t) => {
  const host = await fixture(t);
  await host.json(await host.request('POST', '/annotations', { annotationid: NOTE, subject: 'no document' }), 201);
  const read = await host.json(await host.request('GET', `/annotations(${NOTE})?$select=filesize,isdocument`), 200);
  assert.equal(read.filesize, 0);
  assert.equal(read.isdocument, false);
  const response = await host.request('POST', '/InitializeAnnotationBlocksDownload', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.annotation', annotationid: NOTE },
  });
  assert.equal(response.status, 400);
  assert.deepEqual((await response.json()).error, {
    code: '0x80072524',
    message: 'Invalid file records found for requested annotation',
  });
});

test('a note commit whose target table has no filesize column is refused and writes no note', async (t) => {
  const host = await fixture(t);
  const started = await host.json(
    await host.request('POST', '/InitializeAnnotationBlocksUpload', {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
    }),
    200,
  );
  const token = started.FileContinuationToken;
  const blockId = Buffer.from('block-01').toString('base64');
  const uploaded = await host.request('POST', '/UploadBlock', {
    FileContinuationToken: token,
    BlockId: blockId,
    BlockData: Buffer.from('x').toString('base64'),
  });
  assert.equal(uploaded.status, 204);
  const before = (host.store.state.tables.annotation ?? []).length;
  const response = await host.request('POST', '/CommitAnnotationBlocksUpload', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
    BlockList: [blockId],
    FileContinuationToken: token,
  });
  assert.equal(response.status, 400);
  const { error } = await response.json();
  assert.equal(error.code, '0x80041103');
  assert.ok(
    error.message.startsWith(
      "'sample' entity doesn't contain attribute with Name = 'filesize' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).",
    ),
  );
  assert.equal((host.store.state.tables.annotation ?? []).length, before);
});
