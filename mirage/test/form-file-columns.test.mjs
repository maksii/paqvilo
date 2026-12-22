// @test-kind unproven: the save of a form's file and image columns follows the rendered control's own part and hidden field names; the hosted postback of a chosen file was not captured
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { portalRecordWrites } from '../lib/form-service.mjs';
import { submitNativePostback } from '../lib/native-form-submission.mjs';
import { nativeFormControlIds, nativeFormPostbackDescriptor } from '../lib/native-postback.mjs';
import { ticketSite, basicForm, rowId } from './support/ticket-forms-site.mjs';

const NAME = { name: 'x_name', type: 'text', label: 'Name' };
const DOC = { name: 'x_doc', type: 'file', dataverseType: 'file', label: 'Document' };
const PHOTO = { name: 'x_photo', type: 'image', dataverseType: 'image', label: 'Photo' };
const RECORD = rowId('d', 1);
const ROUTE = `/?id=${RECORD}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const text = (name, content = 'hello') => ({ name, type: 'text/plain', content });
const image = (name, content = PNG) => ({ name, type: 'image/png', content });

const editSite = (t, { extra = '', fields = [NAME, DOC, PHOTO], files = {}, ...rest } = {}) =>
  ticketSite(t, {
    liquid: '{% entityform name: "edit" %}',
    files: { 'edit.basicform.yml': basicForm('edit', 'edit', `adx_hideformonsuccess: false\n${extra}`), ...files },
    schemas: { edit: { entity: 'x_ticket', mode: 100000001, fields } },
    ...rest,
  });
const update = (site, values, options = {}) =>
  site.submit('edit', 'UpdateButton', { x_name: 'Typed', ...values }, { route: ROUTE, multipart: true, ...options });
const row = (site) => site.rows('x_ticket')[0];
const content = async (site, column) => {
  const answer = await fetch(`${site.app.url}/_api/x_tickets(${RECORD})/${column}/$value`, {
    headers: site.headers,
  });
  return answer.status === 200 ? Buffer.from(await answer.arrayBuffer()) : null;
};

test('a chosen file and image are stored, kept, replaced and deleted with the record', async (t) => {
  const site = await editSite(t);
  const saved = await update(site, { x_doc_input_file: text('first.txt'), x_photo_input_file: image('me.png') });
  assert.equal(saved.status, 200);
  assert.match(saved.html, /Saved/);
  assert.equal(row(site).x_name, 'Typed');
  assert.equal(row(site).x_doc_name, 'first.txt');
  assert.equal(String(await content(site, 'x_doc')), 'hello');
  assert.deepEqual((await content(site, 'x_photo')).subarray(0, 8), PNG.subarray(0, 8));
  assert.equal(site.rows('annotation').length, 0);

  // The form offers the stored file's link and the stored image, and both can be deleted.
  const page = await site.page(ROUTE);
  assert.match(page, /<span id="x_doc_file_name">first\.txt<\/span>/);
  assert.match(page, /id="x_doc_delete_button"/);
  assert.match(page, /<div class="image-inline"><a target="_blank"><img src="data:image\/png;base64,/);
  assert.match(page, /onclick="deleteImage\(this, 'x_photo'\);">/);

  // Nothing chosen: a browser posts an empty part per file input.
  const empty = { name: '', type: 'application/octet-stream', content: '' };
  const stored = row(site);
  await update(site, { x_name: 'Kept', x_doc_input_file: empty, x_photo_input_file: empty });
  assert.equal(row(site).x_name, 'Kept');
  assert.equal(row(site).x_doc, stored.x_doc);
  assert.equal(row(site).x_photo, stored.x_photo);

  await update(site, { x_doc_input_file: text('second.txt', 'changed'), x_dochidden_file_change: 'upload' });
  assert.equal(row(site).x_doc_name, 'second.txt');
  assert.equal(String(await content(site, 'x_doc')), 'changed');

  await update(site, { x_dochidden_file_change: 'delete', x_photohidden_image_change: 'true', x_photohidden: '' });
  assert.equal(row(site).x_doc ?? null, null);
  assert.equal(row(site).x_photo ?? null, null);
  assert.equal(await content(site, 'x_doc'), null);
});

test('what a column refuses is a message at the form and leaves the whole record unchanged', async (t) => {
  const site = await editSite(t, {
    mutate: (initial) => {
      initial.mappings.x_ticket.fields.x_doc.MaxSizeInKB = 1;
      initial.simulator.platformOverrides = { BlockedAttachments: 'exe' };
    },
  });
  assert.match(await site.page(ROUTE), /onchange="fileLoad\(this, 'x_doc', '1024', '0\.00098'\);"/);
  for (const [values, message] of [
    [{ x_doc_input_file: text('big.txt', 'x'.repeat(2000)) }, /Document: Attachment file size is too big\./],
    [{ x_doc_input_file: text('run.exe') }, /Document: /],
    [{ x_doc_input_file: text('empty.txt', '') }, /Document: This file is empty\./],
    [{ x_photo_input_file: image('me.png', 'no image') }, /Photo: /],
    // The first column's file is not left behind by the second one's refusal.
    [{ x_doc_input_file: text('good.txt'), x_photo_input_file: image('me.png', 'no image') }, /Photo: /],
  ]) {
    const refused = await update(site, values);
    assert.equal(refused.status, 200, refused.html.slice(0, 200));
    assert.match(refused.html, /The form could not be submitted for the following reasons:/);
    assert.match(refused.html, message);
    assert.match(refused.html, /value="Typed"/);
    assert.equal(row(site).x_name, 'Ticket 1');
    assert.equal(row(site).x_doc ?? null, null);
    assert.equal(row(site).x_photo ?? null, null);
  }
});

test('a validation error or a refused record save stores no file', async (t) => {
  const site = await editSite(t, {
    fields: [NAME, { name: 'x_count', type: 'number', dataverseType: 'int', label: 'Count' }, DOC],
  });
  const refused = await update(site, { x_count: 'abc', x_doc_input_file: text('first.txt') });
  assert.match(refused.html, /Count must be a valid integer value\./);
  assert.equal(row(site).x_doc ?? null, null);
});

test('an attached note and a file column are saved by one post, each in its own place', async (t) => {
  const site = await editSite(t, { extra: 'adx_attachfile: true' });
  await update(site, { AttachFile: text('note.txt', 'note'), x_doc_input_file: text('column.txt') });
  assert.equal(row(site).x_doc_name, 'column.txt');
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['note.txt'],
  );
});

test('file parts that belong to no editable column of the submitted form are ignored', async (t) => {
  const site = await editSite(t, {
    liquid: '{% entityform name: "edit" %}{% entityform name: "other" %}<input type="file" name="my_upload">',
    files: {
      'other.basicform.yml': basicForm('other', 'edit', 'adx_attachfile: true'),
    },
    schemas: Object.fromEntries(
      ['edit', 'other'].map((form) => [
        form,
        { entity: 'x_ticket', mode: 100000001, fields: [NAME, DOC, { ...PHOTO, readOnly: true }] },
      ]),
    ),
  });
  const other = nativeFormControlIds('entityform', 'other').names;
  const saved = await update(
    site,
    { x_photo_input_file: image('readonly.png'), x_secret_input_file: text('forged.txt') },
    {
      extra: [
        ['my_upload', text('custom.txt')],
        [`${other}x_doc_input_file`, text('other.txt')],
        [`${other}AttachFile`, text('note.txt')],
      ],
    },
  );
  assert.equal(saved.status, 200, saved.html.replace(/<[^>]+>/g, ' ').slice(-1500));
  assert.equal(row(site).x_name, 'Typed');
  assert.equal(row(site).x_doc ?? null, null);
  assert.equal(row(site).x_photo ?? null, null);
  assert.equal(site.rows('annotation').length, 0);
});

test('an insert form offers no upload and ignores a posted file', async (t) => {
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: { 'new.basicform.yml': basicForm('new', 'insert') },
    schemas: { new: { entity: 'x_ticket', mode: 100000000, fields: [NAME, DOC] } },
  });
  assert.doesNotMatch(await site.page(), /<input[^>]*type="file"/);
  const saved = await site.submit('new', 'InsertButton', { x_name: 'New', x_doc_input_file: text('a.txt') });
  assert.equal(saved.status, 200);
  assert.equal(site.ticket('New').x_doc ?? null, null);
});

test('a visitor without Write on the table stores no file', async (t) => {
  const site = await editSite(t, {
    mutate: (initial) => {
      initial.permissions.find((rule) => rule.entity === 'x_ticket').operations = ['read'];
    },
  });
  await update(site, { x_doc_input_file: text('first.txt') });
  assert.equal(row(site).x_doc ?? null, null);
  assert.equal(row(site).x_name, 'Ticket 1');
});

test('an advanced form step stores the files of its record, and the next step can delete them', async (t) => {
  const site = await ticketSite(t, {
    liquid: '{% webform name: "wizard" %}',
    files: {
      'wizard.advancedform.yml':
        'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false',
    },
    schemas: {
      wizard: {
        initialStepId: 'one',
        steps: [
          { stepId: 'one', nextStepId: 'two', entity: 'x_ticket', title: 'One', mode: 100000000, fields: [NAME] },
          {
            stepId: 'two',
            previousStepId: 'one',
            nextStepId: null,
            entity: 'x_ticket',
            title: 'Two',
            mode: 100000001,
            fields: [NAME, DOC],
          },
        ],
      },
    },
  });
  await site.page();
  const first = await site.submit('wizard', 'NextButton', { x_name: 'Wizard' }, { kind: 'webform' });
  assert.equal(first.status, 302, first.html.slice(0, 300));
  const saved = await site.submit(
    'wizard',
    'NextButton',
    { x_name: 'Wizard', x_doc_input_file: text('step.txt') },
    { kind: 'webform', route: first.location },
  );
  assert.ok([200, 302].includes(saved.status), saved.html.slice(0, 300));
  assert.equal(site.ticket('Wizard').x_doc_name, 'step.txt');
});

test('an edit dialog saves a file column', async (t) => {
  const site = await editSite(t);
  const route = `/_portal/modal-form-template-path/site?entityformid=edit&id=${RECORD}`;
  const html = await site.page(route);
  const name = /name="([^"]*)x_doc_input_file"/.exec(html)?.[1];
  assert.ok(name, html.slice(0, 400));
  const body = new FormData();
  const target = /name="([^"]*UpdateButton)"/.exec(html)[1];
  for (const [key, value] of [
    ['__EVENTTARGET', target],
    ['__EVENTARGUMENT', ''],
    ['__RequestVerificationToken', site.app.csrf],
    [`${name}x_name`, 'Dialog'],
  ])
    body.append(key, value);
  body.append(`${name}x_doc_input_file`, new Blob(['dialog']), 'dialog.txt');
  const answer = await fetch(site.app.url + route, { method: 'POST', headers: site.headers, body });
  assert.equal(answer.status, 200, (await answer.text()).slice(0, 300));
  assert.equal(row(site).x_name, 'Dialog');
  assert.equal(row(site).x_doc_name, 'dialog.txt');
});

test('a file above 8 MiB within the column limit is stored', async (t) => {
  const site = await editSite(t);
  const large = 'x'.repeat(9 * 1024 * 1024);
  const saved = await update(site, { x_doc_input_file: text('large.txt', large) });
  assert.equal(saved.status, 200);
  assert.equal(row(site).x_doc_name, 'large.txt');
  assert.equal((await content(site, 'x_doc')).length, large.length);
});

test('the JSON transport stores a file column and refuses one the form does not offer', async (t) => {
  const site = await editSite(t, {
    fields: [NAME, DOC, { ...PHOTO, readOnly: true }],
    mutate: (initial) => {
      initial.simulator.observed = { nativeFormTransport: 'json', evidence: 'Invented loopback fixture' };
    },
  });
  const file = {
    operation: 'upload',
    name: 'json.txt',
    type: 'text/plain',
    content: Buffer.from('json').toString('base64'),
  };
  const post = (values, fileColumns) =>
    site.api('/__sim/forms/entityform/edit/submit', 'POST', {
      recordId: RECORD,
      action: 'submit',
      values,
      fileColumns,
      query: { id: RECORD },
    });
  const saved = await post({ x_name: 'Json' }, [{ field: 'x_doc', ...file }]);
  assert.equal(saved.status, 200, saved.text);
  assert.equal(row(site).x_doc_name, 'json.txt');
  for (const field of ['x_photo', 'x_missing', 'x_name']) {
    const refused = await post({ x_name: 'Refused' }, [{ field, ...file }]);
    assert.equal(refused.status, 403, field);
  }
  const deleted = await post({ x_name: 'Json' }, [{ field: 'x_doc', operation: 'delete' }]);
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(row(site).x_doc ?? null, null);
  assert.equal(row(site).x_name, 'Json');
});

test('a storage route takes the bytes of a saved file column', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-file-route-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const memory = pathToFileURL(path.join(import.meta.dirname, '../lib/storage-memory.mjs')).href;
  await fs.writeFile(
    path.join(dir, 'pack.mjs'),
    `import { createMemoryStorage } from '${memory}';
export default { id: 'contoso-files', name: 'Contoso files', description: 'Invented storage', matches: () => true,
  presets: () => ({}), storageProviders: { plain: ({ id }) => ({ ...createMemoryStorage({ id }), readSync: undefined }) } };\n`,
  );
  const site = await editSite(t, {
    options: {
      dataPacks: [{ id: 'contoso-files', module: path.join(dir, 'pack.mjs') }],
      providers: {
        storage: { plain: { kind: 'pack:contoso-files/plain' } },
        routes: { dataverseFiles: 'plain' },
      },
    },
  });
  await update(site, { x_doc_input_file: text('routed.txt', 'routed') });
  assert.equal(row(site).x_doc_name, 'routed.txt');
  assert.equal(String(await content(site, 'x_doc')), 'routed');
  await update(site, { x_dochidden_file_change: 'delete' });
  assert.equal(await content(site, 'x_doc'), null);
});

test('the live bridge sends the file after the record, and a refused record sends no file', async (t) => {
  const requests = [];
  let refuse = false;
  const answer = (status, body = {}) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
  const liveBridge = {
    origin: 'https://portal.example.test',
    configure() {},
    status: () => ({ connected: true }),
    async close() {},
    async request(url, { method = 'GET', body } = {}) {
      if (method === 'GET')
        return url.startsWith(`/_api/x_tickets(${RECORD})`)
          ? answer(200, { x_ticketid: RECORD, x_name: 'Live' })
          : answer(200, { value: [{ x_ticketid: RECORD, x_name: 'Live' }] });
      requests.push([method, url, body && String(body)]);
      return refuse ? answer(403) : answer(method === 'PATCH' ? 200 : 204, { x_ticketid: RECORD });
    },
  };
  const site = await editSite(t, {
    options: { liveBridge, allowLiveWrites: true },
    mutate: (initial) => {
      initial.settings.permissionMode = 'permissive';
      Object.assign(initial.simulator, {
        mode: 'live',
        identity: { id: rowId('c', 1), contactId: rowId('c', 1), roles: [] },
        live: { origin: 'https://portal.example.test', allowWrites: true },
      });
    },
  });
  const saved = await update(site, { x_doc_input_file: text('a file.txt', 'live') });
  assert.equal(saved.status, 200, saved.html.slice(0, 400));
  assert.deepEqual(requests, [
    ['PATCH', `/_api/x_tickets(${RECORD})`, JSON.stringify({ x_name: 'Typed' })],
    ['PUT', `/_api/x_tickets(${RECORD})/x_doc?x-ms-file-name=a%20file.txt`, 'live'],
  ]);
  requests.length = 0;
  await update(site, { x_dochidden_file_change: 'delete' });
  assert.deepEqual(requests[1], ['DELETE', `/_api/x_tickets(${RECORD})/x_doc`, undefined]);
  requests.length = 0;
  refuse = true;
  await update(site, { x_doc_input_file: text('a.txt') });
  assert.deepEqual(
    requests.map(([method]) => method),
    ['PATCH'],
  );
});

// @test-kind security: enhanced authorization's user is held to the column security of the file column, whatever the form allowed
test('a file write carries the enhanced principal, so its column security is checked', () => {
  const calls = [];
  const store = (principal) => ({
    recordPipeline: { organizationApi: { records: { fileContentSyncInternal: (c) => calls.push(c) } } },
    portalAuthorization: { principal: () => principal },
  });
  const user = { systemuserid: rowId('e', 1) };
  for (const principal of [{ user }, {}])
    portalRecordWrites(store(principal)).file('x_ticket', RECORD, 'x_doc', { operation: 'delete' }, { id: 'visitor' });
  assert.deepEqual(
    calls.map((c) => [c.user, c.authorized]),
    [
      [user, false],
      [undefined, true],
    ],
  );
});

// @test-kind contract: the runtime says that a file chosen on one generated step is not carried to the next one
test('a file chosen before Next of an auto-generated step form is reported', async () => {
  const descriptor = nativeFormPostbackDescriptor({
    kind: 'entityform',
    formId: 'edit',
    fields: [{ name: 'x_name' }],
    fileColumns: [{ name: 'x_doc', control: 'file' }],
    actions: [{ button: 'NextButton', action: 'tab', actionIndex: 1 }],
  });
  const context = { kind: 'entityform', formId: 'edit', entity: 'x_ticket', recordId: RECORD, mode: 100000001 };
  const diagnostics = [];
  const { result } = await submitNativePostback(
    [['__EVENTTARGET', `${descriptor.ids.buttons}NextButton`]],
    [{ descriptor, context }],
    {
      requestUrl: `http://localhost${ROUTE}`,
      attachments: [
        { field: `${descriptor.ids.names}x_doc_input_file`, name: 'a.txt', type: 'text/plain', content: '' },
      ],
      diagnostic: (entry) => diagnostics.push(entry.code),
    },
  );
  assert.deepEqual(result, { outcome: { type: 'tab' } });
  assert.deepEqual(diagnostics, ['FORM_TAB_FILE_NOT_KEPT']);
});

// @test-kind contract: an upload whose bytes could not be stored has ended, while its staged note can still be deleted
test('the note of an attached file that the storage refused can be deleted and is never saved', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-file-refused-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const memory = pathToFileURL(path.join(import.meta.dirname, '../lib/storage-memory.mjs')).href;
  await fs.writeFile(
    path.join(dir, 'pack.mjs'),
    `import { createMemoryStorage } from '${memory}';
export default { id: 'contoso-files', name: 'Contoso files', description: 'Invented storage', matches: () => true,
  presets: () => ({}), storageProviders: { full: ({ id }) => ({ ...createMemoryStorage({ id }),
    put: async () => { throw new Error('The storage is full.'); } }) } };\n`,
  );
  const site = await editSite(t, {
    extra: 'adx_attachfile: true',
    options: {
      dataPacks: [{ id: 'contoso-files', module: path.join(dir, 'pack.mjs') }],
      providers: { storage: { full: { kind: 'pack:contoso-files/full' } }, routes: { annotations: 'full' } },
    },
  });
  const headers = { ...site.headers, __RequestVerificationToken: site.app.csrf, 'content-type': 'text/plain' };
  const call = (route, method, extra = {}, body = undefined) =>
    fetch(`${site.app.url}/_api/file/${route}`, { method, headers: { ...headers, ...extra }, body });
  const started = await call(`InitializeFileUpload/note?formType=basic&formId=edit&regardingId=${RECORD}`, 'POST', {
    'x-ms-file-name': 'a.txt',
    'x-ms-file-size': '3',
  });
  assert.equal(started.status, 200);
  headers.cookie += `; ${started.headers.get('set-cookie').split(';', 1)[0]}`;
  const { AnnotationId, FileContinuationToken } = await started.json();
  const upload = () =>
    call(
      `UploadFileBlock/note?noteId=${AnnotationId}&offset=0`,
      'PUT',
      { 'x-ms-file-continuation-token': FileContinuationToken },
      'abc',
    );
  assert.equal((await upload()).status, 500);
  assert.equal((await upload()).status, 404);
  assert.equal(site.rows('annotation').length, 1);
  assert.equal((await call(`delete/note?noteId=${AnnotationId}`, 'DELETE')).status, 204);
  assert.equal(site.rows('annotation').length, 0);
});
