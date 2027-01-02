// @test-kind unproven: the file controls of a form save, keep and delete files as their rendered markup and hidden fields describe; what a hosted page does was captured only for the tests with a tag of their own
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { signInContext } from '../testing/session.mjs';
import { sharedBrowser } from './shared-browser.mjs';
import { ticketSite, basicForm, rowId, CONTACT } from '../test/support/ticket-forms-site.mjs';

const NAME = { name: 'x_name', type: 'text', label: 'Name' };
const DOC = { name: 'x_doc', type: 'file', dataverseType: 'file', label: 'Document' };
const PHOTO = { name: 'x_photo', type: 'image', dataverseType: 'image', label: 'Photo' };
const FORM = rowId('e', 1);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const text = (name, size = 10) => ({ name, mimeType: 'text/plain', buffer: Buffer.alloc(size, 'x') });

const browser = sharedBrowser({ headless: true });

async function visitor(t, site) {
  const page = await browser.page(t);
  await signInContext(page.context(), site.app, CONTACT, { roles: ['Member'] });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { page, errors };
}
const save = (page, button) => Promise.all([page.waitForNavigation(), page.locator(button).click()]);

for (const transport of ['postback', 'json'])
  test(`the file and image controls choose, replace, refuse and delete a file (${transport})`, async (t) => {
    const site = await ticketSite(t, {
      liquid: `{% entityform name: "${FORM}" %}<input type="file" id="own" name="my_input_file">`,
      files: { 'edit.basicform.yml': basicForm(FORM, 'edit', 'adx_hideformonsuccess: false') },
      schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields: [NAME, DOC, PHOTO] } },
      mutate: (initial) => {
        initial.mappings.x_ticket.fields.x_doc.MaxSizeInKB = 1;
        initial.mappings.x_ticket.fields.x_photo.MaxSizeInKB = 500;
        initial.simulator.observed = { nativeFormTransport: transport, evidence: 'Invented loopback fixture' };
      },
    });
    const { page, errors } = await visitor(t, site);
    const row = () => site.rows('x_ticket')[0];
    const photo = page.locator('input[type="file"][id="x_photo"]'),
      names = page.locator('.break-file-name'),
      chooser = async (button) => {
        const [opened] = await Promise.all([page.waitForEvent('filechooser'), page.locator(button).click()]);
        return opened;
      };
    const url = `${site.app.url}/?id=${rowId('d', 1)}`;
    await page.goto(url);
    // The client API reads the limits of the same controls, a part of a megabyte included.
    const limits = await page.evaluate(async () => {
      const $pages = await globalThis.Microsoft.PowerPages.onPagesClientApiReady();
      const [form] = $pages.currentPage.forms.getAll();
      return ['x_doc', 'x_photo'].map((name) => form.getControlByLogicalName(name).maxFileSizeInByte);
    });
    assert.deepEqual(limits, [1024, 512_000]);
    await page.locator('#own').setInputFiles(text('own.txt'));

    await (await chooser('button#x_doc')).setFiles(text('first.txt'));
    assert.equal((await names.innerText()).trim(), 'first.txt');
    assert.equal(await page.locator('button#x_doc').innerText(), 'Change File');
    await (await chooser('#x_photo_input_image')).setFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG });
    assert.equal(await page.locator('.break-image-name').innerText(), 'me.png');
    assert.equal(await page.locator('.image-inline img').isVisible(), true);
    await save(page, '#UpdateButton');
    assert.equal(row().x_doc_name, 'first.txt');
    assert.ok(row().x_photo);
    // The next save of the page that answered keeps both.
    const first = row();
    await save(page, '#UpdateButton');
    assert.equal(row().x_doc, first.x_doc);
    assert.equal(row().x_photo, first.x_photo);

    // An empty image changes nothing: the stored one stays shown and saved.
    await page.goto(url);
    await photo.setInputFiles({ name: 'empty.png', mimeType: 'image/png', buffer: Buffer.alloc(0) });
    assert.equal(await page.locator('.image-inline img').isVisible(), true);
    const stored = row();
    await save(page, '#UpdateButton');
    assert.equal(row().x_doc, stored.x_doc);
    assert.equal(row().x_photo, stored.x_photo);

    // A deletion waits for the save.
    await page.goto(url);
    await page.locator('#x_doc_delete_button').click();
    await page.locator('.buttonfordeleteimage').click();
    assert.equal((await names.innerText()).trim(), 'No file selected');
    assert.equal(await page.locator('.image-inline').isVisible(), false);
    assert.equal(row().x_doc, stored.x_doc);
    await save(page, '#UpdateButton');
    assert.equal(row().x_doc ?? null, null);
    assert.equal(row().x_photo ?? null, null);
    assert.deepEqual(errors, []);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, on a basic edit form whose file column has a file: choosing a file over the column's size shows the size message, hides the link and Delete and sets "delete"; Submit saves the form and the file is gone
for (const transport of ['postback', 'json'])
  test(`a file over the column's size removes the stored file with the next save (${transport})`, async (t) => {
    const site = await ticketSite(t, {
      liquid: `{% entityform name: "${FORM}" %}`,
      files: { 'edit.basicform.yml': basicForm(FORM, 'edit', 'adx_hideformonsuccess: false') },
      schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields: [NAME, DOC] } },
      mutate: (initial) => {
        initial.mappings.x_ticket.fields.x_doc.MaxSizeInKB = 1;
        initial.simulator.observed = { nativeFormTransport: transport, evidence: 'Invented loopback fixture' };
      },
    });
    const { page, errors } = await visitor(t, site);
    const row = () => site.rows('x_ticket')[0];
    const input = page.locator('[id="x_doc_input_file"]');
    await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
    await input.setInputFiles(text('first.txt'));
    await save(page, '#UpdateButton');
    assert.equal(row().x_doc_name, 'first.txt');

    await input.setInputFiles(text('big.txt', 2000));
    assert.match(await page.locator('.error_message [role="alert"]').innerText(), /too large/);
    assert.equal((await page.locator('.break-file-name').innerText()).trim(), 'No file selected');
    assert.equal(await page.locator('#x_doc_delete_button').isVisible(), false);
    assert.equal(await page.locator('button#x_doc').innerText(), 'Choose File');
    assert.equal(await page.locator('[id="x_dochidden_file_change"]').inputValue(), 'delete');
    assert.equal(await page.locator('[id="x_dochidden_filename"]').inputValue(), '');
    await page.fill('#x_name', 'Renamed');
    await save(page, '#UpdateButton');
    assert.equal(row().x_name, 'Renamed');
    assert.equal(row().x_doc ?? null, null);
    assert.equal(row().x_doc_name ?? null, null);
    assert.deepEqual(errors, []);
  });

// @test-kind observation: the recorded form script (crmentityformview.js, the same file on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site) marks the stored file for deletion when the chosen file is empty or exceeds the page's total, counts chosen files in sizeOfFiles, and hides the choose button behind a chosen image
test('an empty file and one over the total of the page mark the stored file for deletion', async (t) => {
  const site = await ticketSite(t, {
    liquid: `{% entityform name: "${FORM}" %}`,
    files: { 'edit.basicform.yml': basicForm(FORM, 'edit', 'adx_hideformonsuccess: false') },
    schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields: [NAME, DOC, PHOTO] } },
  });
  const { page, errors } = await visitor(t, site);
  const row = () => site.rows('x_ticket')[0];
  const input = page.locator('[id="x_doc_input_file"]');
  const photo = page.locator('input[type="file"][id="x_photo"]');
  const change = page.locator('[id="x_dochidden_file_change"]');
  const total = () => page.evaluate(() => globalThis.sizeOfFiles);
  await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
  assert.equal(await page.evaluate(() => globalThis.maxAllowedRequestSize), 122_880_000);
  await input.setInputFiles(text('first.txt'));
  await input.setInputFiles(text('second.txt', 30));
  assert.equal(await total(), 30);
  await photo.setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG });
  assert.equal(await total(), 30 + PNG.length);
  assert.equal(await page.locator('#x_photo_input_image').isVisible(), false);
  assert.equal(
    await page.locator('.image-inline p[role="alert"]').getAttribute('aria-label'),
    'Image uploaded successfully',
  );
  await page.locator('.buttonfordeleteimage').click();
  assert.equal(await page.locator('#x_photo_input_image').isVisible(), true);
  assert.equal(await total(), 30);
  await save(page, '#UpdateButton');
  assert.equal(row().x_doc_name, 'second.txt');

  await page.evaluate(() => (globalThis.maxAllowedRequestSize = 20));
  await input.setInputFiles(text('third.txt', 21));
  assert.match(await page.locator('.error_message [role="alert"]').innerText(), /total size of all attachments/);
  assert.equal(await change.inputValue(), 'delete');
  assert.equal(await total(), 0);
  await page.reload();
  await input.setInputFiles(text('none.txt', 0));
  assert.match(await page.locator('.error_message [role="alert"]').innerText(), /empty/);
  assert.equal(await change.inputValue(), 'delete');
  assert.equal(
    await page.locator('button#x_doc [role="alert"]').getAttribute('aria-label'),
    'File deleted successfully',
  );
  await save(page, '#UpdateButton');
  assert.equal(row().x_doc ?? null, null);
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, on a basic edit form with a file column: a chosen file is part of the one multipart POST of the form, with "upload" in the hidden field, and Delete sets "delete" there
test('a chosen file is sent with the one post of the form', async (t) => {
  const site = await ticketSite(t, {
    liquid: `{% entityform name: "${FORM}" %}`,
    files: { 'edit.basicform.yml': basicForm(FORM, 'edit', 'adx_hideformonsuccess: false') },
    schemas: { [FORM]: { entity: 'x_ticket', mode: 100000001, fields: [NAME, DOC] } },
  });
  const { page, errors } = await visitor(t, site);
  await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
  const change = page.locator('[id="x_dochidden_file_change"]');
  assert.equal(await change.inputValue(), '');
  await page.locator('[id="x_doc_input_file"]').setInputFiles(text('first.txt'));
  assert.equal(await change.inputValue(), 'upload');
  const sent = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') sent.push([request.method(), request.headers()['content-type'].split(';')[0]]);
  });
  await save(page, '#UpdateButton');
  assert.deepEqual(sent, [['POST', 'multipart/form-data']]);
  assert.equal(site.rows('x_ticket')[0].x_doc_name, 'first.txt');
  assert.equal(await change.inputValue(), '');
  await page.locator('#x_doc_delete_button').click();
  assert.equal(await change.inputValue(), 'delete');
  assert.deepEqual(errors, []);
});

const attachSite = (t, extra, { mode = 'insert', transport = 'postback' } = {}) =>
  ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm(
        'new',
        mode,
        `adx_attachfile: true\nadx_attachfilelabel: File\nadx_attachfileallowmultiple: true\n${extra}`,
      ),
    },
    schemas: { new: { entity: 'x_ticket', mode: mode === 'edit' ? 100000001 : 100000000, fields: [NAME] } },
    mutate: (initial) => {
      initial.simulator.observed = { nativeFormTransport: transport, evidence: 'Invented loopback fixture' };
    },
  });
const settled = async (page) => {
  await page.evaluate(() => globalThis.__ppAttachUploads);
};
const sizeRefusal = (names, limit) =>
  `${names} could not be uploaded as it's over the allowed size limit. Reduce each file to up to ${limit} and try again.`;
const control = (page) =>
  page.evaluate(() => ({
    ids: JSON.parse(document.getElementById('AttachFile_HiddenField_AnnotationIds').value || '[]').length,
    listed: [...document.querySelectorAll('#newdivforfileinfo .filename')].map((item) => item.title.split(' ')[0]),
    full: document.getElementById('UploadButton').disabled,
    chosen: document.getElementById('AttachFile').files.length,
  }));

// @test-kind unproven+observation: recorded 2026-12-24 on a Power Pages site, two runs: a file over the form's size or of another type leaves the list with its dialog, the form's own message replaces the text and the accepted file goes on; the free place, the later selection and the count are a local model
test('a refused file of a selection leaves the accepted ones and gives its place back', async (t) => {
  const site = await attachSite(
    t,
    'adx_maximumnooffiles: 3\nadx_attachfilemaxsize: 1\nadx_attachfileacceptextensions: .txt\nadx_attachfilerestrictaccept: true\nadx_attachfiletypeerrormessage: Text files only',
  );
  const { page, errors } = await visitor(t, site);
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const input = page.locator('#AttachFile');
  await input.setInputFiles([text('a.txt'), text('big.txt', 2000), text('c.pdf')]);
  await settled(page);
  assert.deepEqual(await control(page), { ids: 1, listed: ['a.txt'], full: false, chosen: 0 });
  assert.equal(await page.locator('#ModalToShowErrorForFileSize').isVisible(), true);
  assert.equal(await page.locator('#file-size').textContent(), sizeRefusal('big.txt', '1.0 KB'));
  assert.equal(await page.locator('#file-type').textContent(), 'Text files only');
  await page.evaluate(() => {
    globalThis.closeModalForFileSize();
    globalThis.closeModalForFileType();
  });
  await input.setInputFiles([text('b.txt'), text('c.txt')]);
  await settled(page);
  assert.deepEqual(await control(page), { ids: 3, listed: ['a.txt', 'b.txt', 'c.txt'], full: true, chosen: 0 });
  await save(page, '#InsertButton');
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['a.txt', 'b.txt', 'c.txt'],
  );
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a request to open a file that fails with an empty 500, a network error or an HTML 403 shows no line and no dialog, the file stays in the list with its cancel icon, Submit stays free and the icon removes the file without a request
for (const [failure, fail] of [
  ['an empty 500', (route) => route.fulfill({ status: 500, contentType: 'text/html', body: '' })],
  ['a network error', (route) => route.abort()],
  ['an HTML 403', (route) => route.fulfill({ status: 403, contentType: 'text/html', body: '<!DOCTYPE html>' })],
])
  test(`after ${failure} to the request that opens a file, the file stays listed until it is cancelled`, async (t) => {
    const site = await attachSite(t, 'adx_maximumnooffiles: 1\nadx_attachfilerequired: true');
    const { page, errors } = await visitor(t, site);
    const sent = [];
    page.on('request', (request) => {
      if (request.url().includes('/_api/file/')) sent.push(request.method());
    });
    await page.route(/InitializeFileUpload/, fail, { times: 1 });
    await page.goto(site.app.url + '/');
    await page.fill('#x_name', 'Attached');
    const input = page.locator('#AttachFile'),
      cancel = page.locator('#newdivforfileinfo .cancelIconDiv');
    await input.setInputFiles(text('a.txt'));
    await settled(page);
    assert.deepEqual(await control(page), { ids: 0, listed: ['a.txt'], full: true, chosen: 0 });
    assert.equal(await page.locator('.errordiv.generic').isVisible(), false);
    assert.equal(await page.locator('#InsertButton').isDisabled(), false);
    await cancel.click();
    assert.deepEqual(await control(page), { ids: 0, listed: [], full: false, chosen: 0 });
    assert.deepEqual(sent, ['POST']);
    // Required still refuses the post without a stored file.
    await page.locator('#InsertButton').click();
    assert.match(await page.locator('.validation-summary').innerText(), /File is a required field\./);
    assert.equal(site.ticket('Attached'), undefined);
    await input.setInputFiles(text('a.txt'));
    await settled(page);
    await save(page, '#InsertButton');
    assert.deepEqual(savedNames(site), ['a.txt']);
    assert.deepEqual(errors, []);
  });

// @test-kind unproven: the cancel icon of a failed file is offered when that file fails, also while another file of the selection has no answer (several files were not recorded that way)
test('a failed file has its cancel icon while another file of the selection is still pending', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 2');
  const { page, errors } = await visitor(t, site);
  const later = Promise.withResolvers();
  await page.route(/InitializeFileUpload/, async (route) => {
    if (route.request().headers()['x-ms-file-name'] === 'first.txt')
      return route.fulfill({ status: 500, contentType: 'text/html', body: '' });
    await later.promise;
    return route.continue();
  });
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  await page.locator('#AttachFile').setInputFiles([text('first.txt'), text('second.txt')]);
  const cancel = page.locator('#newdivforfileinfo .cancelIconDiv');
  await cancel.waitFor({ timeout: 10_000 });
  await cancel.click();
  assert.deepEqual(await control(page), { ids: 0, listed: ['second.txt'], full: false, chosen: 0 });
  later.resolve();
  await settled(page);
  assert.deepEqual(await control(page), { ids: 1, listed: ['second.txt'], full: false, chosen: 0 });
  assert.equal(await cancel.count(), 0);
  await save(page, '#InsertButton');
  assert.deepEqual(savedNames(site), ['second.txt']);
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs for an empty 500 and one for a network error: a block that fails shows nothing, the file stays listed and Submit disabled; the cancel icon sends the delete, the empty note is gone and the form saves
for (const [failure, fail] of [
  ['an empty 500', (route) => route.fulfill({ status: 500, contentType: 'text/html', body: '' })],
  ['a network error', (route) => route.abort()],
])
  test(`after ${failure} to a block, Submit is disabled until the file is cancelled`, async (t) => {
    const site = await attachSite(t, 'adx_maximumnooffiles: 2');
    const { page, errors } = await visitor(t, site);
    await page.route(/UploadFileBlock/, fail, { times: 1 });
    await page.goto(site.app.url + '/');
    await page.fill('#x_name', 'Attached');
    const button = page.locator('#InsertButton');
    await page.locator('#AttachFile').setInputFiles(text('a.txt'));
    await settled(page);
    assert.deepEqual(await control(page), { ids: 0, listed: ['a.txt'], full: false, chosen: 0 });
    assert.equal(await page.locator('.errordiv.generic').isVisible(), false);
    assert.equal(await button.isDisabled(), true);
    const deleted = page.waitForResponse(/file\/delete\/note/);
    await page.locator('#newdivforfileinfo .cancelIconDiv').click();
    assert.equal((await deleted).status(), 204);
    await page.locator('#newdivforfileinfo .custom-button').waitFor({ state: 'detached' });
    assert.equal(await button.isDisabled(), false);
    await save(page, '#InsertButton');
    assert.ok(site.ticket('Attached'));
    assert.deepEqual(savedNames(site), []);
    assert.deepEqual(errors, []);
  });

// @test-kind unproven+observation: recorded 2026-12-24 on a Power Pages site, two runs: Submit is disabled from the first answer of InitializeFileUpload until every opened file is complete; the order of the notes is a local model
test('Submit is disabled until every opened file is complete, and the notes keep the order of the choice', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 3');
  const { page, errors } = await visitor(t, site);
  const warnings = pendingWarnings(page);
  const later = Promise.withResolvers();
  await page.route(/UploadFileBlock/, async (route) => {
    if (route.request().headers()['x-ms-file-name'] === 'first.txt') await later.promise;
    await route.continue();
  });
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const input = page.locator('#AttachFile'),
    button = page.locator('#InsertButton');
  assert.equal(await button.isDisabled(), false);
  const opened = page.waitForRequest(/UploadFileBlock/);
  await input.setInputFiles(text('first.txt'));
  await opened;
  assert.equal(await button.isDisabled(), true);
  const second = page.waitForResponse(/UploadFileBlock/);
  await input.setInputFiles(text('second.txt'));
  await second;
  assert.equal(await button.isDisabled(), true, 'the first file is not complete');
  later.resolve();
  await settled(page);
  assert.equal(await button.isDisabled(), false);
  await save(page, '#InsertButton');
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['first.txt', 'second.txt'],
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, []);
});

const savedNames = (site) => site.rows('annotation').map((note) => note.filename);
/** The local warnings of a Submit that left a file out. */
const pendingWarnings = (page) => {
  const warnings = [];
  page.on('console', (message) => {
    if (message.text().startsWith('FORM_ATTACHMENT_UPLOAD_PENDING')) warnings.push([message.type(), message.text()]);
  });
  return warnings;
};
const PENDING_ONE = [
  'warning',
  'FORM_ATTACHMENT_UPLOAD_PENDING: Submit was pressed before the upload of 1 file(s) had an answer; the form is saved without them, as on the hosted site.',
];

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, on a basic edit form: Submit is enabled while the request that opens a file has no answer, and the form saves without the file when the request has not reached the server, or with one empty note when only its answer is late
for (const [moment, held, notes] of [
  ['the request has not reached the server', true, []],
  ['only the answer is late', false, [null]],
])
  test(`a Submit while ${moment} saves without the file`, async (t) => {
    const site = await attachSite(t, 'adx_maximumnooffiles: 1', { mode: 'edit' });
    const { page, errors } = await visitor(t, site);
    const warnings = pendingWarnings(page);
    const later = Promise.withResolvers(),
      reached = Promise.withResolvers();
    await page.route(/InitializeFileUpload/, async (route) => {
      const response = held ? null : await route.fetch();
      reached.resolve();
      await later.promise;
      // The page that asked is gone by now.
      await (response ? route.fulfill({ response }) : route.abort()).catch(() => {});
    });
    await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
    await page.fill('#x_name', 'Attached');
    await page.locator('#AttachFile').setInputFiles(text('a.txt'));
    await reached.promise;
    assert.equal(await page.locator('#UpdateButton').isDisabled(), false);
    await save(page, '#UpdateButton');
    later.resolve();
    assert.ok(site.ticket('Attached'));
    assert.deepEqual(
      site.rows('annotation').map((note) => note.filename ?? null),
      notes,
    );
    // Said once for the developer; the page and the post are as on the hosted site.
    assert.deepEqual(warnings, [PENDING_ONE]);
    assert.deepEqual(errors, []);
  });

// @test-kind unproven: a file of a selection that has its answer is in the post although another file of the selection has none; only the pending file is left out and counted (a selection of several files was not recorded around Submit)
test('a Submit while the second file has no answer saves the first and counts one', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 2');
  const { page, errors } = await visitor(t, site);
  const warnings = pendingWarnings(page);
  const later = Promise.withResolvers();
  await page.route(/InitializeFileUpload/, async (route) => {
    if (route.request().headers()['x-ms-file-name'] !== 'second.txt') return route.continue();
    await later.promise;
    await route.abort().catch(() => {});
  });
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const first = page.waitForResponse(/UploadFileBlock/);
  await page.locator('#AttachFile').setInputFiles([text('first.txt'), text('second.txt')]);
  await first;
  await page.waitForFunction(() => !document.getElementById('InsertButton').disabled);
  await save(page, '#InsertButton');
  later.resolve();
  assert.deepEqual(savedNames(site), ['first.txt']);
  assert.deepEqual(warnings, [PENDING_ONE]);
  assert.deepEqual(errors, []);
});

const png = (name, size = 300) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.concat([PNG, Buffer.alloc(5000)], size),
});
const GOOD = png('good.png');
const ANY = 'adx_attachfileaccept: "*/*"\nadx_attachfilemaxsize: 2';
const PNG_TYPES = 'adx_attachfileaccept: image/png\nadx_attachfileacceptextensions: .png';
const PNG_ONLY = `${PNG_TYPES}\nadx_attachfilerestrictaccept: true`;
const LIMIT = '\nadx_attachfilemaxsize: 2';
const SIZE = 'You’re over the file size limit';
const TYPE = 'Unsupported file formats';
const OPENED = ['POST good.png 200', 'PUT good.png 204'];
/** Sends the page's request `method` for second.png with another value of one header. */
const spoil = (method, name, value) => (page) =>
  page.route(/_api\/file\//, (route) => {
    const headers = route.request().headers();
    const spoiled = route.request().method() === method && headers['x-ms-file-name'] === 'second.png';
    return route.continue(spoiled ? { headers: { ...headers, [name]: value } } : {});
  });
/** Answers the page's request to open second.png in the browser, so the server never sees it. */
const answer = (status, body) => (page) =>
  page.route(/InitializeFileUpload/, (route) =>
    route.request().headers()['x-ms-file-name'] === 'second.png'
      ? route.fulfill({ status, contentType: 'application/json; charset=utf-8', body })
      : route.continue(),
  );
const NO_PERMISSION =
  '{"ErrorCode":"AU0005","ErrorMessage":"User does not have required permissions to {0} attachments."}';
const NO_PLACE = '{"ErrorCode":"AU00039","ErrorMessage":null}';
// Five files that are chosen together; the organization blocks the last one.
const EVERY_TYPE = {
  files: [
    png('a.png'),
    text('b.txt'),
    { ...text('c.zip'), mimeType: 'application/x-zip-compressed' },
    { ...text('d.xyz'), mimeType: 'application/octet-stream' },
    { ...text('e.exe'), mimeType: 'application/x-msdownload' },
  ],
  sent: ['a.png', 'b.txt', 'c.zip', 'd.xyz'].flatMap((name) => [`POST ${name} 200`, `PUT ${name} 204`]),
  notes: ['a.png', 'b.txt', 'c.zip', 'd.xyz'],
  dialogs: { [TYPE]: 'e.exe are not supported. You can upload *  files.' },
  refused: 'POST e.exe 400 {"ErrorCode":"AU00029","ErrorMessage":null}',
};
// Each case: the form, the chosen files, and what the page sent for them, showed and saved.
const CASES = {
  'two files that are fine': {
    form: ANY,
    files: [GOOD, png('second.png')],
    sent: [...OPENED, 'POST second.png 200', 'PUT second.png 204'],
    notes: ['good.png', 'second.png'],
  },
  'a file over the size': {
    form: ANY,
    files: [GOOD, png('large.png', 5000)],
    dialogs: { [SIZE]: sizeRefusal('large.png', '2.0 KB') },
  },
  'a file over the size that is chosen first': {
    form: ANY,
    files: [png('large.png', 5000), GOOD],
    dialogs: { [SIZE]: sizeRefusal('large.png', '2.0 KB') },
  },
  'only a file over the size': {
    form: ANY,
    files: [png('large.png', 5000)],
    dialogs: { [SIZE]: sizeRefusal('large.png', '2.0 KB') },
    sent: [],
    notes: [],
  },
  'a file of another type': {
    form: PNG_ONLY,
    files: [GOOD, text('words.txt')],
    dialogs: { [TYPE]: 'words.txt are not supported. You can upload png, .png  files.' },
  },
  'a file of another type, without "Restrict files to accept"': {
    form: PNG_TYPES,
    files: [GOOD, text('words.txt')],
    dialogs: { [TYPE]: 'words.txt are not supported. You can upload png, .png  files.' },
  },
  'a file of another type and one over the size, with the messages of the form': {
    form: `${PNG_ONLY}\nadx_attachfilemaxsize: 2\nadx_attachfiletypeerrormessage: Contoso takes pictures\nadx_attachfilesizeerrormessage: Contoso takes small files`,
    files: [GOOD, text('words.txt'), png('large.png', 5000)],
    dialogs: { [SIZE]: 'Contoso takes small files', [TYPE]: 'Contoso takes pictures' },
  },
  'two files over the size': {
    form: PNG_ONLY + LIMIT,
    files: [GOOD, png('large1.png', 5000), png('large2.png', 6000)],
    dialogs: { [SIZE]: sizeRefusal('large1.png , large2.png', '2.0 KB') },
  },
  'two files of another type': {
    form: PNG_ONLY + LIMIT,
    files: [GOOD, text('one.txt'), { ...text('two.csv'), mimeType: 'text/csv' }],
    dialogs: { [TYPE]: 'one.txt , two.csv are not supported. You can upload png, .png  files.' },
  },
  'a file that is over the size and of another type': {
    form: PNG_ONLY + LIMIT,
    files: [{ ...png('large.txt', 5000), mimeType: 'text/plain' }],
    dialogs: {
      [SIZE]: sizeRefusal('large.txt', '2.0 KB'),
      [TYPE]: 'large.txt are not supported. You can upload png, .png  files.',
    },
    sent: [],
    notes: [],
  },
  'an empty file': {
    form: ANY,
    files: [GOOD, png('empty.png', 0)],
    line: 'empty.png could not be uploaded because it has null size.',
    refused: 'POST empty.png 400 {"ErrorCode":"AU00010","ErrorMessage":"File is missing in the request."}',
  },
  'a file name that the server calls invalid': {
    form: ANY,
    files: [GOOD, text('x.exe::$DATA')],
    line: 'x.exe::$DATA could not be uploaded because it has null size.',
    refused:
      'POST x.exe%3A%3A%24DATA 400 {"ErrorCode":"AU0009","ErrorMessage":"Header is missing or contains invalid value in the request headers: Header - x-ms-file-name contains an invalid file name"}',
  },
  'a name that is only a blocked extension': {
    form: ANY,
    files: [GOOD, text('.exe')],
    dialogs: { [TYPE]: '.exe are not supported. You can upload *  files.' },
    refused: 'POST .exe 400 {"ErrorCode":"AU00029","ErrorMessage":null}',
  },
  'a blocked extension with two dots behind it': {
    form: ANY,
    files: [GOOD, text('x.exe..')],
    line: 'x.exe.. could not be uploaded because it has null size.',
    refused:
      'POST x.exe.. 400 {"ErrorCode":"AU0009","ErrorMessage":"Header is missing or contains invalid value in the request headers: Header - x-ms-file-name contains an invalid file name"}',
  },
  'a blocked extension with a dot behind it': {
    form: ANY,
    files: [GOOD, text('x.exe.')],
    line: 'x.exe. could not be uploaded because it doesn’t match the file storage configuration.',
    refused: 'POST x.exe. 500 {"ErrorCode":"AU00016","ErrorMessage":"Failed to create note record."}',
    emptyNotes: 1,
  },
  'a blocked extension with a blank behind it': {
    form: ANY,
    files: [GOOD, text('x.exe ')],
    line: 'x.exe  could not be uploaded because it doesn’t match the file storage configuration.',
    refused: 'POST x.exe%20 500 {"ErrorCode":"AU00016","ErrorMessage":"Failed to create note record."}',
    emptyNotes: 1,
  },
  'a file with a blocked extension': {
    form: ANY,
    files: [GOOD, text('words.bat')],
    dialogs: { [TYPE]: 'words.bat are not supported. You can upload *  files.' },
    refused: 'POST words.bat 400 {"ErrorCode":"AU00029","ErrorMessage":null}',
  },
  'a file whose size the server refuses': {
    form: ANY,
    files: [GOOD, png('second.png')],
    before: spoil('POST', 'x-ms-file-size', '5000'),
    dialogs: { [SIZE]: sizeRefusal('second.png', '2.0 KB') },
    refused: 'POST second.png 400 {"ErrorCode":"AU00038","ErrorMessage":null}',
  },
  'files of every type under */*': { form: ANY, ...EVERY_TYPE },
  'files of every type under */* with "Restrict files to accept"': {
    form: `${ANY}\nadx_attachfilerestrictaccept: true`,
    ...EVERY_TYPE,
  },
  'a text file under image/* with "Restrict files to accept"': {
    form: 'adx_attachfileaccept: image/*\nadx_attachfilerestrictaccept: true',
    files: [png('a.png'), text('b.txt')],
    sent: ['POST a.png 200', 'PUT a.png 204'],
    notes: ['a.png'],
    dialogs: { [TYPE]: 'b.txt are not supported. You can upload image  files.' },
  },
  'a file that the visitor may not attach': {
    form: PNG_ONLY + LIMIT,
    files: [GOOD, png('second.png')],
    before: answer(403, NO_PERMISSION),
    line: 'second.png could not be uploaded because it doesn’t match the file storage configuration.',
    refused: `POST second.png 403 ${NO_PERMISSION}`,
  },
  'a file for which the server has no place left': {
    form: PNG_ONLY + LIMIT,
    files: [GOOD, png('second.png')],
    before: answer(400, NO_PLACE),
    dialogs: { 'File upload limit reached': 'None of the files could be uploaded. You can upload a maximum of 5' },
    refused: `POST second.png 400 ${NO_PLACE}`,
    full: true,
  },
};
/** Chooses the files of a case on the edit form of a ticket and answers what the page shows and has sent. */
async function chooseFiles(t, { form, files, before }) {
  const site = await attachSite(t, `adx_maximumnooffiles: 5\n${form}`, { mode: 'edit' });
  const { page, errors } = await visitor(t, site);
  const sent = [];
  const described = async (response) => {
    const request = response.request();
    const entry = `${request.method()} ${request.headers()['x-ms-file-name']} ${response.status()}`;
    return response.status() >= 400 ? `${entry} ${await response.text()}` : entry;
  };
  page.on('response', (response) => {
    if (response.url().includes('/_api/file/')) sent.push(described(response));
  });
  await before?.(page);
  await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
  await page.locator('#AttachFile').setInputFiles(files);
  await settled(page);
  const shown = await page.evaluate(() => {
    const visible = (node) => node.getClientRects().length > 0;
    const title = (modal) => modal.querySelector('.modal-title').firstChild.textContent;
    return {
      dialogs: Object.fromEntries(
        // The fixture loads no Bootstrap style sheet, which hides a closed dialog; an open one has its own style.
        [...document.querySelectorAll('.modal.errors')]
          .filter((modal) => modal.style.display === 'block')
          .map((modal) => [title(modal), modal.querySelector('.modal-body').textContent]),
      ),
      lines: [...document.querySelectorAll('.errordiv')]
        .filter(visible)
        .map((node) => node.querySelector('span[class]').textContent),
    };
  });
  return { site, page, errors, shown, sent: await Promise.all(sent) };
}
const button = (page) => page.locator('#UpdateButton');

for (const [
  name,
  { dialogs = {}, line, refused, sent = OPENED, notes = ['good.png'], emptyNotes = 0, full = false, ...chosen },
] of Object.entries(CASES))
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the requests, texts, Submit and notes of a selection on an edit form that allows several files; the blocked extension is one of the organization's default list, the size that the server refuses is the page's own request with one changed header, and the answers for a missing permission and for no place left were made in the browser
  test(`Attach File on an edit form: ${name}`, async (t) => {
    const { site, page, errors, shown, sent: requests } = await chooseFiles(t, chosen);
    assert.deepEqual(shown, { dialogs, lines: line ? [line] : [] });
    assert.deepEqual(requests.sort(), [...sent, ...(refused ? [refused] : [])].sort());
    assert.deepEqual((await control(page)).listed, notes);
    assert.equal(await button(page).isDisabled(), false);
    await page.evaluate(() => {
      globalThis.closeModalForFileSize();
      globalThis.closeModalForFileType();
      globalThis.closeModalForFileLimit();
    });
    assert.equal((await control(page)).full, full, 'the Upload button');
    await save(page, '#UpdateButton');
    assert.match(await page.locator('#MessagePanel').innerText(), /Saved/);
    // A note without a file stays on the row, also after the save.
    const saved = site.rows('annotation').map((note) => note.filename ?? null);
    assert.deepEqual(saved.filter(Boolean).sort(), [...notes].sort());
    assert.equal(saved.length - notes.length, emptyNotes);
    assert.deepEqual(errors, []);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the browser gives d.xyz an empty type, both requests name application/octet-stream, and the note has that type
test('Attach File on an edit form: a file without a type is sent and stored as application/octet-stream', async (t) => {
  const types = [];
  const { site, errors } = await chooseFiles(t, {
    form: ANY,
    files: [text('d.xyz')],
    before: async (page) => {
      // Which types a browser knows depends on the computer, so the page reads an empty one for this file.
      await page.addInitScript(() => Object.defineProperty(File.prototype, 'type', { get: () => '' }));
      page.on('request', (request) => {
        if (request.url().includes('/_api/file/')) types.push([request.method(), request.headers()['x-ms-file-type']]);
      });
    },
  });
  assert.deepEqual(types, [
    ['POST', 'application/octet-stream'],
    ['PUT', 'application/octet-stream'],
  ]);
  assert.deepEqual(
    site.rows('annotation').map((note) => [note.filename, note.mimetype]),
    [['d.xyz', 'application/octet-stream']],
  );
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: one POST for each empty file, and one red line that grows in the order of the answers. The hosted page sends the requests at once and the second answer came first; Mirage sends one after the other, so the first file is named first
test('Attach File on an edit form: two empty files share one red line', async (t) => {
  const lines = [];
  const { site, page, errors, shown, sent } = await chooseFiles(t, {
    form: PNG_ONLY + LIMIT,
    files: [png('empty1.png', 0), png('empty2.png', 0)],
    before: async (visited) => {
      await visited.exposeFunction('noteLine', (line) => lines.push(line));
      await visited.addInitScript(() =>
        document.addEventListener('DOMContentLoaded', () => {
          const line = document.querySelector('.retrySpanforgeneric');
          if (line)
            new MutationObserver(() => globalThis.noteLine(line.textContent)).observe(line, { childList: true });
        }),
      );
    },
  });
  const line = (names) => `${names} could not be uploaded because it has null size.`;
  assert.deepEqual(lines, [line('empty1.png'), line('empty1.png , empty2.png')]);
  assert.deepEqual(shown, { dialogs: {}, lines: [line('empty1.png , empty2.png')] });
  const refused = '400 {"ErrorCode":"AU00010","ErrorMessage":"File is missing in the request."}';
  assert.deepEqual(sent, [`POST empty1.png ${refused}`, `POST empty2.png ${refused}`]);
  assert.deepEqual((await control(page)).listed, []);
  assert.equal(await button(page).isDisabled(), false);
  await save(page, '#UpdateButton');
  assert.deepEqual(site.rows('annotation'), []);
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, the block of the page's own request sent with an invented continuation token: no DELETE follows, Submit stays disabled, Upload does not, and the staged note stays empty
test('Attach File on an edit form: a refused block leaves Submit disabled and an empty note', async (t) => {
  const { site, page, errors, shown, sent } = await chooseFiles(t, {
    form: ANY,
    files: [GOOD, png('second.png')],
    before: spoil('PUT', 'x-ms-file-continuation-token', 'invented'),
  });
  assert.deepEqual(shown, {
    dialogs: {},
    lines: ['second.png could not be uploaded because it doesn’t match the file storage configuration.'],
  });
  assert.deepEqual(
    sent.sort(),
    [...OPENED, 'POST second.png 200', 'PUT second.png 400 {"ErrorCode":"AU00036","ErrorMessage":null}'].sort(),
  );
  assert.deepEqual(await control(page), { ids: 1, listed: ['good.png'], full: false, chosen: 0 });
  assert.equal(await button(page).isDisabled(), true);
  assert.deepEqual(
    site.rows('annotation').map((note) => [note.filename ?? null, note.notetext]),
    [
      ['good.png', '*WEB*'],
      [null, '*WEB*'],
    ],
  );
  assert.deepEqual(errors, []);
});

test('the JSON transport saves the files the control has uploaded, once', async (t) => {
  for (const mode of ['insert', 'edit']) {
    const site = await attachSite(t, 'adx_maximumnooffiles: 5\nadx_hideformonsuccess: false', {
      mode,
      transport: 'json',
    });
    const { page, errors } = await visitor(t, site);
    const button = mode === 'edit' ? '#UpdateButton' : '#InsertButton';
    const names = () => site.rows('annotation').map((note) => note.filename);
    await page.goto(`${site.app.url}/?id=${rowId('d', 1)}`);
    await page.fill('#x_name', 'Attached');
    await page.locator('#AttachFile').setInputFiles([text('a.txt'), text('b.txt')]);
    await settled(page);
    await save(page, button);
    assert.deepEqual(names(), ['a.txt', 'b.txt'], mode);
    // The form stays visible with its values; its next save has no file of the last one.
    await save(page, button);
    assert.deepEqual(names(), ['a.txt', 'b.txt'], mode);
    assert.match(await page.locator('#MessagePanel').innerText(), /Saved/);
    assert.equal(site.rows('x_ticket').length, mode === 'edit' ? 2 : 4);
    assert.deepEqual(errors, []);
  }
});
