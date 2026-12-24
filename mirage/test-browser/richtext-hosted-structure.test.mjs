// @test-kind observation: hosted captures (2026-12-04/05, a form page's rich text control host):PcfControl_<hex> > <column>_Container > <column>_ControlView > td.fullPageEditorContainer > iframe.fullPageContentEditorFrame holding the editor chrome and iframe.cke_wysiwyg_frame; the Image flow follows the Power Pages rich text editor tutorial (Learn: msdyn_richtextfiles row naming the parent table, column and row, msdyn_imageblob upload, full-size image read on the /api/data path), not a hosted capture; restated on an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { statefulSimulatorPage } from './shared-browser.mjs';
import { authoredRichText } from '../test/support/rich-text-value.mjs';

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

async function fixture(t, { mode = 100000001, richTextFiles = true, body = '<p>Saved text.</p>' } = {}) {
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
  const { app, page, errors } = await statefulSimulatorPage(t, {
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
  });
  await page.addInitScript(() => {
    window.readyEvents = [];
    window.addEventListener('rteEditorReady', (event) => window.readyEvents.push(event.detail));
  });
  const url = mode === 100000000 ? app.url : `${app.url}/?id=${ROW}`;
  return { app, page, errors, url };
}

const chrome = (page) => page.frameLocator('iframe.fullPageContentEditorFrame');
const editing = (page) => chrome(page).frameLocator('iframe.cke_wysiwyg_frame').locator('body');

test('the local editor has the hosted host, frame chain and readiness that portal scripts address', async (t) => {
  const { page, errors, url } = await fixture(t);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const structure = await page.evaluate(
    (control) => {
      const host = document.getElementById('PcfControl_' + control);
      const frame = host?.querySelector(
        ':scope > span#x_body_Container > div#x_body_ControlView td.fullPageEditorContainer > iframe.fullPageContentEditorFrame',
      );
      // As an authored script reaches the editing body: the outer frame's first nested frame, then its body.
      const nested = frame?.contentWindow.document.querySelectorAll('iframe')[0];
      const body = nested?.contentWindow.document.querySelector('body');
      return {
        logicalControl: host?.closest('div.control')?.getAttribute('data-logical-name') ?? null,
        sandboxed: [frame, nested].map((item) => item?.hasAttribute('sandbox') || item?.hasAttribute('srcdoc')),
        origins: [frame, nested].map((item) => item?.contentWindow.location.origin === location.origin),
        chrome: Boolean(frame?.contentDocument.querySelector('.cke .cke_contents > iframe.cke_wysiwyg_frame')),
        editable: body?.matches('.cke_editable[contenteditable=true]') ?? false,
        text: body?.innerText,
      };
    },
    CONTROL.replaceAll('-', ''),
  );
  assert.deepEqual(structure, {
    logicalControl: 'x_body',
    sandboxed: [false, false],
    origins: [true, true],
    chrome: true,
    editable: true,
    text: 'Saved text.',
  });
  // The portal's readiness check: the first editor element in the container renders text once the saved data is bound.
  const ready = await page.evaluate(() => {
    const container = document.querySelector('div.control[data-logical-name="x_body"]');
    const first = container.querySelector('.cke_editable, [contenteditable="true"], iframe');
    return first.tagName === 'IFRAME' ? first.contentDocument.body.innerText.trim().length > 0 : false;
  });
  assert.equal(ready, true);
  // Learn: the editor announces itself on window.top with the parent table and column.
  assert.deepEqual(await page.evaluate(() => window.readyEvents), [
    { parentEntity: { typeName: 'x_note', fieldName: 'x_body' } },
  ]);
  // An authored move of the editor reloads its frame; the editor writes its documents again with the current text.
  await editing(page).evaluate((body) => {
    body.innerHTML = '<p>Moved text.</p>';
    body.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => {
    const cell = document.querySelector('td.fullPageEditorContainer');
    const frame = cell.querySelector('iframe');
    frame.remove();
    cell.append(frame);
  });
  await editing(page).getByText('Moved text.').waitFor();
  assert.equal(
    await page.evaluate(() => window.CKEDITOR.instances.x_body_editor.getData()),
    authoredRichText('<p>Moved text.</p>'),
  );
  assert.deepEqual(errors, []);
});

test('Image stores a rich text file for the row and column, uploads its bytes and inserts the full-size image the portal serves', async (t) => {
  const { app, page, errors, url } = await fixture(t);
  const requests = [];
  page.on('request', (request) => {
    if (/\/_api\/msdyn_richtextfiles/.test(request.url()))
      requests.push([request.method(), new URL(request.url()).pathname, request.postDataBuffer()]);
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const chooser = page.waitForEvent('filechooser');
  await chrome(page).getByRole('button', { name: 'Image' }).click();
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
  assert.equal(html, authoredRichText(`<p>Saved text.<img src="${src}"></p>`));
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

test('without the rich text file table in the Web API there is no image command; a form creating its row cannot insert one yet', async (t) => {
  {
    const { page, errors, url } = await fixture(t, { richTextFiles: false });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
    assert.equal(await chrome(page).getByRole('button', { name: 'Bold' }).count(), 1);
    assert.equal(await chrome(page).getByRole('button', { name: 'Image' }).count(), 0);
    assert.deepEqual(errors, []);
  }
  {
    const { page, errors, url } = await fixture(t, { mode: 100000000 });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
    const image = chrome(page).getByRole('button', { name: 'Image' });
    assert.equal(await image.isDisabled(), true);
    assert.equal(await image.getAttribute('title'), 'Save the record to insert images.');
    assert.deepEqual(await page.evaluate(() => window.readyEvents), [
      { parentEntity: { typeName: 'x_note', fieldName: 'x_body' } },
    ]);
    assert.deepEqual(errors, []);
  }
});
