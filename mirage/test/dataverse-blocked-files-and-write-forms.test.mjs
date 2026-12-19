// @test-kind observation: live cov6-writes/1797653103584 writes.r6-note-blocked-extension, writes.r6-file-column-blocked-extension, writes.r6-delete-if-match-malformed, writes.r6-batch-boundary-parameter-forms, writes.r6-note-update-and-nav-create and writes.r6-annotation-commit-unknown-block, on an invented table
// Blocked extensions from the organization row, DELETE precondition forms, $batch boundary parameters and note block commits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { organizationRecord } from '../lib/organization-context.mjs';

const ITEM = '6c000000-0000-4000-8000-000000000001';
const BLOCKED = {
  code: '0x80043e09',
  message: 'The attachment is either not a valid type or is too large. It cannot be uploaded or downloaded.',
};

async function fixture(t) {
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
    },
    tables: { sample: [{ sampleid: ITEM, name: 'kept' }] },
  });
  await host.store.transact(() => {
    organizationRecord(host.store).blockedattachments = 'bat;exe';
  });
  return host;
}
const b64 = (text) => Buffer.from(text).toString('base64');
const errorOf = async (response, status) => {
  assert.equal(response.status, status);
  return (await response.json()).error;
};

test('a note or a file column named with an extension the organization blocks is refused in any case', async (t) => {
  const host = await fixture(t);
  for (const filename of ['a.exe', 'a.EXE'])
    assert.deepEqual(
      await errorOf(
        await host.request('POST', '/annotations', { subject: 's', filename, documentbody: b64('x') }),
        400,
      ),
      BLOCKED,
    );
  await host.json(
    await host.request('POST', '/annotations', { subject: 's', filename: 'a.svg', documentbody: b64('x') }),
    201,
  );
  const single = await host.request('PATCH', `/samples(${ITEM})/attachment`, null, {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'a.exe',
  });
  assert.deepEqual(await errorOf(single, 400), BLOCKED);
  const init = await host.request('POST', '/InitializeFileBlocksUpload', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
    FileAttributeName: 'attachment',
    FileName: 'a.exe',
  });
  assert.deepEqual(await errorOf(init, 400), BLOCKED);
  assert.equal(host.store.state.tables.sample[0].attachment, undefined);
});

test('a DELETE ignores a bare version, refuses an If-Match list with 405 and a version beside If-None-Match', async (t) => {
  const host = await fixture(t);
  const list = await host.request('DELETE', `/samples(${ITEM})`, null, { 'if-match': 'W/"0", W/"1"' });
  assert.deepEqual(await errorOf(list, 405), {
    code: '0x80060888',
    message: `Only one ETag is allowed in samples(${ITEM}) action.`,
  });
  assert.equal(list.headers.get('x-content-type-options'), null);
  const both = await host.request('DELETE', `/samples(${ITEM})`, null, { 'if-match': '"x"', 'if-none-match': '*' });
  assert.deepEqual(await errorOf(both, 400), {
    code: '0x80060888',
    message:
      "The specified combination of If-Match having a version number and If-None-Match having * or a version number isn't valid.",
  });
  assert.equal(host.store.state.tables.sample.length, 1);
  assert.equal((await host.request('DELETE', `/samples(${ITEM})`, null, { 'if-match': '12345' })).status, 204);
  assert.equal(host.store.state.tables.sample.length, 0);
});

test('a $batch boundary may follow another parameter and have spaces around its equals sign', async (t) => {
  const host = await fixture(t);
  for (const [type, boundary] of [
    ['multipart/mixed; charset=utf-8; boundary=b1', 'b1'],
    ['multipart/mixed; boundary = b2', 'b2'],
  ]) {
    const body = `--${boundary}\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET /api/data/v9.2/WhoAmI HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n--${boundary}--\r\n`;
    const sent = await fetch(`${host.server.origin}/api/data/v9.2/$batch`, {
      method: 'POST',
      headers: { authorization: host.bearer, 'content-type': type },
      body,
    });
    const text = await sent.text();
    assert.equal(sent.status, 200, text);
    assert.match(text, /HTTP\/1\.1 200 OK/);
  }
});

test('a note names its object table, and a body added by an update without a type is application/octet-stream', async (t) => {
  const host = await fixture(t);
  const NOTE = '6c000000-0000-4000-8000-000000000002';
  const ACCOUNT = '6c000000-0000-4000-8000-000000000003';
  await host.json(await host.request('POST', '/accounts', { accountid: ACCOUNT, name: 'object' }), 201);
  await host.json(
    await host.request('POST', '/annotations', {
      annotationid: NOTE,
      subject: 'nav',
      'objectid_account@odata.bind': `/accounts(${ACCOUNT})`,
    }),
    201,
  );
  assert.equal(
    (await host.request('PATCH', `/annotations(${NOTE})`, { documentbody: b64('world'), filename: 'b.txt' })).status,
    200,
  );
  const read = await host.json(
    await host.request('GET', `/annotations(${NOTE})?$select=objecttypecode,mimetype,filesize,isdocument`),
    200,
  );
  assert.equal(read.objecttypecode, 'account');
  assert.equal(read.mimetype, 'application/octet-stream');
  assert.equal(read.filesize, 5);
  assert.equal(read.isdocument, true);
});

test('a note block commit naming a block never uploaded fails unnamed; an attachment Target without its activity is refused first', async (t) => {
  const host = await fixture(t);
  const token = (
    await host.json(
      await host.request('POST', '/InitializeAnnotationBlocksUpload', {
        Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
      }),
      200,
    )
  ).FileContinuationToken;
  const blockId = b64('block-01');
  assert.equal(
    (
      await host.request('POST', '/UploadBlock', {
        FileContinuationToken: token,
        BlockId: blockId,
        BlockData: b64('x'),
      })
    ).status,
    204,
  );
  const unknown = await host.request('POST', '/CommitAnnotationBlocksUpload', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
    BlockList: [b64('none')],
    FileContinuationToken: token,
  });
  assert.deepEqual(await errorOf(unknown, 400), { code: '0x80040216', message: 'An unexpected error occurred.' });
  const otherRole = await host.request('POST', '/CommitAttachmentBlocksUpload', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.activitymimeattachment', filename: 'a.txt' },
    BlockList: [blockId],
    FileContinuationToken: token,
  });
  assert.deepEqual(await errorOf(otherRole, 400), {
    code: '0x80040203',
    message: 'The attachment cannot be saved. The ObjectTypeCode and ObjectID are missing.',
  });
});
