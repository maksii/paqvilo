// @test-kind contract: Paqvilo's own storage routing migration of state files: one migration on load, idempotent reloads and one diagnostic.
// A state file written without storage routing (inline file data, note documentbody, attachment body) migrates to the storage
// provider once on load, is idempotent on the next load, reports one STORAGE_MIGRATED diagnostic with counts, and Web API reads
// answer with the same data. Without a router the same file loads unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MODES, WIDGET, b64, routingApi, tempRoot } from './storage-routing-fixture.mjs';

const NOTE = '77777777-7777-4777-8777-7777777777d1';
const ATTACHMENT = '77777777-7777-4777-8777-7777777777d2';
const EMAIL = '77777777-7777-4777-8777-7777777777d3';
const FILE_BYTES = Buffer.from('legacy inline file bytes '.repeat(30));
const NOTE_BODY = b64('legacy inline note body '.repeat(30));

async function legacyState(t, root, file, persistence) {
  const h = await routingApi(t, { storage: false, root, file, persistence });
  await h.call('PATCH', `fx_widgets(${WIDGET})/fx_doc`, FILE_BYTES, {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'legacy.txt',
  });
  await h.call('POST', 'annotations', {
    annotationid: NOTE,
    subject: 'Legacy note',
    filename: 'legacy.txt',
    mimetype: 'text/plain',
    documentbody: NOTE_BODY,
  });
  // The block messages name the new attachment itself as Target, with its file name: the commit declares no FileName
  // parameter (live operations-actions CommitAnnotationBlocksUpload.success, $metadata open25 document.012).
  // The Target names the attachment's activity, without which the commit is refused (live cov12-writes/1797712228306
  // writes.r12-note-blocks-update-existing.attachment): a draft email of the fixture.
  await h.call('POST', 'emails', { activityid: EMAIL, subject: 'carrier' });
  const target = {
    '@odata.type': 'Microsoft.Dynamics.CRM.activitymimeattachment',
    activitymimeattachmentid: ATTACHMENT,
    'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`,
    objecttypecode: 'email',
    filename: 'a.txt',
  };
  const init = await h.call('POST', 'InitializeAttachmentBlocksUpload', { Target: target });
  await h.call('POST', 'UploadBlock', {
    BlockId: b64('b0'),
    BlockData: b64('legacy attachment'),
    FileContinuationToken: init.json.FileContinuationToken,
  });
  const attachment = await h.call('POST', 'CommitAttachmentBlocksUpload', {
    Target: target,
    BlockList: [b64('b0')],
    FileContinuationToken: init.json.FileContinuationToken,
  });
  await h.close();
  return attachment.json.ActivityMimeAttachmentId;
}

async function reads(h, attachmentId) {
  return {
    file: (await h.call('GET', `fx_widgets(${WIDGET})/fx_doc/$value`)).buffer.toString(),
    note: (await h.call('GET', `annotations(${NOTE})`)).json.documentbody,
    attachment: (await h.call('GET', `activitymimeattachments(${attachmentId})?$select=body`)).json.body,
  };
}
const expected = { file: FILE_BYTES.toString(), note: NOTE_BODY, attachment: b64('legacy attachment') };

for (const mode of [
  ...MODES,
  { label: 'with a storage router and a journaled state', storage: true, persistence: { journalThresholdBytes: 0 } },
]) {
  // @test-kind observation: live operations-actions CommitAnnotationBlocksUpload.success: the block commit's Target is the new row
  // with its file name, and the message declares no FileName parameter (open25 document.012); the migration itself is Paqvilo's.
  test(`a legacy state file loads ${mode.storage ? 'migrated once and idempotently' : 'unchanged'} ${mode.label}`, async (t) => {
    const root = await tempRoot(t);
    const file = path.join(root, 'state.json');
    const attachmentId = await legacyState(t, root, file, mode.persistence);
    assert.equal(
      (await fs.readFile(file, 'utf8')).includes(NOTE_BODY.slice(0, 40)),
      true,
      'the legacy file holds inline bytes',
    );

    const first = await routingApi(t, { ...mode, root, file });
    assert.deepEqual(await reads(first, attachmentId), expected);
    const migrated = first.diagnostics.filter((d) => d.code === 'STORAGE_MIGRATED');
    const saved = await fs.readFile(file, 'utf8');
    if (!mode.storage) {
      assert.deepEqual(migrated, []);
      assert.equal(saved.includes(NOTE_BODY.slice(0, 40)), true);
      return;
    }
    assert.equal(migrated.length, 1);
    assert.deepEqual(migrated[0].counts, {
      files: 1,
      annotations: 1,
      attachments: 1,
      bytes: FILE_BYTES.length + Buffer.from(NOTE_BODY, 'base64').length + 17,
    });
    assert.equal(saved.includes(NOTE_BODY.slice(0, 40)), false, 'the note body left the state file');
    assert.equal(
      saved.includes(FILE_BYTES.toString('base64').slice(0, 40)),
      false,
      'the file bytes left the state file',
    );
    const keys = await first.blobKeys();
    assert.deepEqual(
      keys.sort(),
      [`annotations/${attachmentId}/1`, `annotations/${NOTE}/1`, keys.find((key) => key.startsWith('files/'))].sort(),
    );
    await first.close();

    const second = await routingApi(t, { storage: true, root, file });
    assert.deepEqual(
      second.diagnostics.filter((d) => d.code === 'STORAGE_MIGRATED'),
      [],
    );
    assert.deepEqual((await second.blobKeys()).sort(), keys.sort());
    assert.deepEqual(await reads(second, attachmentId), expected);
  });
}
