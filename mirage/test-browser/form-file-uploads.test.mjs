// @test-kind unproven: the file controls of a form save, keep and delete files as their rendered markup and hidden fields describe; the hosted scripts' steps after a refused or failed upload were not captured
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { signInContext } from '../testing/session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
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

async function visitor(t, site) {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const context = await browser.newContext();
  await signInContext(context, site.app, CONTACT, { roles: ['Member'] });
  const page = await context.newPage();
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
    const document = page.locator('[id="x_doc_input_file"]'),
      photo = page.locator('input[type="file"][id="x_photo"]'),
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

    // A refused file changes nothing: the stored one stays shown and saved.
    await page.goto(url);
    await document.setInputFiles(text('good.txt'));
    await document.setInputFiles(text('big.txt', 2000));
    assert.match(await page.locator('.error_message [role="alert"]').innerText(), /too large/);
    assert.equal((await names.innerText()).trim(), 'first.txt');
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
const control = (page) =>
  page.evaluate(() => ({
    ids: JSON.parse(document.getElementById('AttachFile_HiddenField_AnnotationIds').value || '[]').length,
    listed: [...document.querySelectorAll('#newdivforfileinfo .filename')].map((item) => item.title.split(' ')[0]),
    full: document.getElementById('UploadButton').disabled,
    chosen: document.getElementById('AttachFile').files.length,
  }));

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
  assert.match(await page.locator('#file-size').textContent(), /big\.txt exceeds the maximum file size\./);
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

test('a failed upload is removed again, and the same file can be chosen once more', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 1\nadx_attachfilerequired: true');
  const { page, errors } = await visitor(t, site);
  const removed = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE') removed.push(new URL(request.url()).searchParams.get('noteId'));
  });
  await page.route(/UploadFileBlock/, (route) => route.fulfill({ status: 500, body: '' }), { times: 1 });
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const input = page.locator('#AttachFile');
  await input.setInputFiles(text('a.txt'));
  await settled(page);
  assert.deepEqual(await control(page), { ids: 0, listed: [], full: false, chosen: 0 });
  assert.equal(await page.locator('.errordiv.generic').isVisible(), true);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^[0-9a-f-]{36}$/);
  // Required still refuses the post without a stored file.
  await page.locator('#InsertButton').click();
  assert.match(await page.locator('.validation-summary').innerText(), /File is a required field\./);
  assert.equal(site.ticket('Attached'), undefined);
  await input.setInputFiles(text('a.txt'));
  await settled(page);
  await save(page, '#InsertButton');
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['a.txt'],
  );
  assert.deepEqual(errors, []);
});

test('Submit waits for every selection and keeps the order the files were chosen in', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 3');
  const { page, errors } = await visitor(t, site);
  const later = Promise.withResolvers();
  await page.route(/UploadFileBlock/, async (route) => {
    if (route.request().headers()['x-ms-file-name'] === 'first.txt') await later.promise;
    await route.continue();
  });
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const input = page.locator('#AttachFile');
  await input.setInputFiles(text('first.txt'));
  const second = page.waitForResponse(/UploadFileBlock/);
  await input.setInputFiles(text('second.txt'));
  await second;
  const navigation = page.waitForNavigation();
  await page.locator('#InsertButton').click();
  assert.equal(site.ticket('Attached'), undefined);
  later.resolve();
  await navigation;
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['first.txt', 'second.txt'],
  );
  assert.deepEqual(errors, []);
});

test('a file that fails while Submit waits for it is not left out of the saved record silently', async (t) => {
  const site = await attachSite(t, 'adx_maximumnooffiles: 1');
  const { page, errors } = await visitor(t, site);
  const later = Promise.withResolvers();
  await page.route(
    /UploadFileBlock/,
    async (route) => {
      await later.promise;
      await route.fulfill({ status: 500, body: '' });
    },
    { times: 1 },
  );
  await page.goto(site.app.url + '/');
  await page.fill('#x_name', 'Attached');
  const input = page.locator('#AttachFile'),
    button = page.locator('#InsertButton');
  await input.setInputFiles(text('a.txt'));
  await button.click();
  assert.equal(await button.isDisabled(), true);
  later.resolve();
  await page.locator('.errordiv.generic').waitFor();
  await page.waitForFunction(() => !document.getElementById('InsertButton').disabled);
  assert.equal(await button.inputValue(), 'Submit');
  assert.equal(site.ticket('Attached'), undefined);
  assert.equal(await page.inputValue('#x_name'), 'Attached');
  await input.setInputFiles(text('a.txt'));
  await save(page, '#InsertButton');
  assert.deepEqual(
    site.rows('annotation').map((note) => note.filename),
    ['a.txt'],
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
