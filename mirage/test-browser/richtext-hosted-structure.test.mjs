// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs (16 page loads): RichTextEditorControlV2 draws its toolbar and text box into the page inside PcfControl_<hex> > <column>_Container > <column>_ControlView, without a frame, before the hidden input, and never sends rteEditorReady; File Attachment > Upload from this device stores an image and puts it into the text as a figure, on a create form and without the table's settings too; restated on an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { sharedBrowser, statefulSimulatorPage } from './shared-browser.mjs';
import { authoredRichText } from '../test/support/rich-text-value.mjs';

// One browser for the file; every test gets a context of its own.
const browser = sharedBrowser({ headless: true });

const ROW = '11111111-1111-4111-8111-111111111111';
const CONTROL = '1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809';
// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const RICH_TEXT_FILE = {
  entitySet: 'msdyn_richtextfiles',
  idColumn: 'msdyn_richtextfileid',
  fields: {
    msdyn_richtextfileid: { dataverseType: 'uniqueidentifier' },
    msdyn_name: { dataverseType: 'nvarchar' },
    msdyn_parententityname: { dataverseType: 'nvarchar' },
    msdyn_parententity_fieldname: { dataverseType: 'nvarchar' },
    msdyn_parentid: { dataverseType: 'nvarchar' },
    msdyn_imageblob: { dataverseType: 'image', canStoreFullImage: true },
  },
};

async function fixture(
  t,
  { mode = 100000001, richTextFiles = true, body = '<p>Saved text.</p>', observed = undefined } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'rte-hosted-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const settings = richTextFiles
    ? "- adx_name: Webapi/msdyn_richtextfile/enabled\n  adx_value: 'true'\n- adx_name: Webapi/msdyn_richtextfile/fields\n  adx_value: 'msdyn_richtextfileid,msdyn_name,msdyn_imageblob,msdyn_parentid,msdyn_parententityname,msdyn_parententity_fieldname'\n"
    : '';
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: template',
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_name: Main\nadx_webtemplateid: main',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html': '{% entityform name: "Note" %}',
    'basic-forms/Note.basicform.yml': `adx_entityformid: note-form\nadx_name: Note\nadx_entityname: x_note\nadx_mode: ${mode}`,
    'basic-forms/Note.body.basicformmetadata.yml':
      'adx_entityformmetadataid: note-body\nadx_entityform: note-form\nadx_type: 100000000\nadx_attributelogicalname: x_body\nadx_controlstyle: 756150001',
    'sitesetting.yml': settings || '[]\n',
  };
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  const { app, page, errors } = await statefulSimulatorPage(t, browser, {
    root,
    state: {
      tables: { x_note: [{ x_noteid: ROW, x_body: body }], msdyn_richtextfile: [] },
      mappings: { x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' }, msdyn_richtextfile: RICH_TEXT_FILE },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: {
        identity: { id: 'editor' },
        componentSchemas: {
          'note-form': {
            entity: 'x_note',
            fields: [
              {
                name: 'x_body',
                type: 'textarea',
                richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl', controlId: `{${CONTROL}}` },
              },
            ],
          },
        },
      },
    },
    richTextCompatibility: true,
    ...(observed ? { observed } : {}),
  });
  await page.addInitScript(() => {
    window.readyEvents = [];
    window.addEventListener('rteEditorReady', (event) => window.readyEvents.push(event.detail));
  });
  const url = mode === 100000000 ? app.url : `${app.url}/?id=${ROW}`;
  return { app, page, errors, url };
}

const command = (page, name) => page.getByRole('toolbar', { name: 'Editor' }).getByRole('button', { name });
const editing = (page) => page.getByRole('textbox', { name: 'Rich Text Editor Control x_note value' });

test('the local editor stands in the page as the hosted one does, and sends no ready event', async (t) => {
  const { page, errors, url } = await fixture(t);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const structure = await page.evaluate(
    (control) => {
      const host = document.getElementById('PcfControl_' + control);
      const view = host?.querySelector(':scope > span#x_body_Container.flexbox > div#x_body_ControlView');
      const text = view?.querySelector('div#RichTextEditorControlV2[role=presentation] div.fui-FluentProvider .ck');
      return {
        logicalControl: host?.closest('div.control')?.getAttribute('data-logical-name') ?? null,
        config: Boolean(host?.querySelector(':scope > #x_body_Container > span#PcfControlConfig_x_body')),
        frames: document.querySelectorAll('iframe').length,
        next: [host?.nextElementSibling?.id, host?.nextElementSibling?.type],
        lastOfColumn: [...document.querySelectorAll('[id^=x_body]')].at(-1).id,
        classes: text?.className,
        attributes: ['role', 'contenteditable', 'aria-label'].map((name) => text?.getAttribute(name)),
        height: text && getComputedStyle(text).height,
        text: text?.innerText,
      };
    },
    CONTROL.replaceAll('-', ''),
  );
  assert.deepEqual(structure, {
    logicalControl: 'x_body',
    config: true,
    frames: 0,
    next: ['x_body', 'hidden'],
    lastOfColumn: 'x_body',
    classes: 'ck ck-content ck-editor__editable ck-editor__editable_inline',
    attributes: ['textbox', 'true', 'Rich Text Editor Control x_note value'],
    height: '200px',
    text: 'Saved text.',
  });
  assert.equal(await command(page, 'Image').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.readyEvents), []);
  // An authored move of the editor keeps the text and the editor working.
  await page.evaluate(() => {
    const view = document.getElementById('RichTextEditorControlV2');
    view.parentElement.prepend(view);
  });
  await editing(page).fill('Moved text.');
  assert.equal(
    await page.evaluate(() => window.CKEDITOR.instances.x_body_editor.getData()),
    authoredRichText('<p>Moved text.</p>'),
  );
  assert.deepEqual(errors, []);
});

// @test-kind contract: observed.richTextReadyEvent "sent" sends the event as Learn describes it, on window.top with the parent table and column in its detail
test('a site that observed the ready event can have it sent', async (t) => {
  const { page, errors, url } = await fixture(t, {
    observed: { richTextReadyEvent: 'sent', evidence: 'Invented observation' },
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.readyEvents), [
    { parentEntity: { typeName: 'x_note', fieldName: 'x_body' } },
  ]);
  assert.deepEqual(errors, []);
});

test('File Attachment stores a rich text file for the row and column, uploads its bytes and inserts the full-size image the portal serves', async (t) => {
  const { app, page, errors, url } = await fixture(t);
  const requests = [];
  page.on('request', (request) => {
    if (/\/_api\/msdyn_richtextfiles/.test(request.url()))
      requests.push([request.method(), new URL(request.url()).pathname, request.postDataBuffer()]);
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const chooser = page.waitForEvent('filechooser');
  await command(page, 'File Attachment').click();
  await page.getByRole('menuitem', { name: 'Upload from this device' }).click();
  await (await chooser).setFiles({ name: 'invented.png', mimeType: 'image/png', buffer: PNG });
  await page.waitForFunction(() => /<img /.test(document.getElementById('x_body').value));
  const [rowFile] = app.store.snapshot().tables.msdyn_richtextfile;
  const id = rowFile.msdyn_richtextfileid;
  assert.deepEqual(
    {
      msdyn_parententityname: rowFile.msdyn_parententityname,
      msdyn_parententity_fieldname: rowFile.msdyn_parententity_fieldname,
      msdyn_parentid: rowFile.msdyn_parentid,
    },
    { msdyn_parententityname: 'x_note', msdyn_parententity_fieldname: 'x_body', msdyn_parentid: ROW },
  );
  assert.deepEqual(
    requests.map(([method, pathname]) => [method, pathname]),
    [
      ['POST', '/_api/msdyn_richtextfiles'],
      ['PUT', `/_api/msdyn_richtextfiles(${id})/msdyn_imageblob`],
    ],
  );
  assert.deepEqual(JSON.parse(requests[0][2].toString()), {
    msdyn_parententityname: 'x_note',
    msdyn_parententity_fieldname: 'x_body',
    msdyn_parentid: ROW,
  });
  const src = `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_imageblob/$value?size=full`;
  const html = JSON.parse(await page.locator('#x_body').inputValue());
  assert.equal(
    html,
    authoredRichText(
      `<p>Saved text.</p><figure class="image" style="display: table; clear: both; text-align: center; margin: 0.9em auto; min-width: 50px; max-width: 100%;"><img style="display: block; aspect-ratio: 1/1; height: auto; max-width: 100%; width: 1px;" src="${src}" width="1" height="1"></figure>`,
    ),
  );
  // The image the editor shows answers with its bytes on the portal origin, on both paths.
  for (const address of [src, src.replace('/api/data/v9.1/', '/_api/')]) {
    const read = await page.evaluate(async (address) => {
      const response = await fetch(address);
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        bytes: [...new Uint8Array(await response.arrayBuffer())],
      };
    }, address);
    assert.deepEqual(read, { status: 200, type: 'application/octet-stream', bytes: [...PNG] }, address);
  }
  assert.equal(
    await editing(page)
      .locator('img')
      .evaluate((image) => image.complete && image.naturalWidth),
    1,
  );
  const posted = page.waitForResponse(
    (response) => response.request().isNavigationRequest() && response.request().method() === 'POST',
  );
  await page.locator('#UpdateButton').click();
  assert.equal((await posted).status(), 200);
  assert.equal(app.store.snapshot().tables.x_note[0].x_body, html);
  assert.deepEqual(errors, []);
});

test('File Attachment is offered without the settings of the file table and on a form that creates its row', async (t) => {
  for (const options of [{ richTextFiles: false }, { mode: 100000000 }]) {
    const { page, errors, url } = await fixture(t, options);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
    const attachment = command(page, 'File Attachment');
    assert.equal(await attachment.isEnabled(), true);
    assert.equal(await attachment.getAttribute('title'), null);
    assert.doesNotMatch(await page.locator('body').innerText(), /Save the record/);
    assert.deepEqual(errors, []);
  }
});
