// @test-kind observation: hosted capture (2026-12-05):the rich text hidden input holds the editor HTML as one JSON string, and an authored MutationObserver that strips the outer quotes and parses the rest with jQuery raises no page error on save; restated on an invented table with an original observer of the same shape
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { authoredRichText, withoutItemIds } from '../test/support/rich-text-value.mjs';
import { postBack, sharedBrowser, statefulSimulatorPage } from './shared-browser.mjs';

// One browser for the file; every test gets a context of its own.
const browser = sharedBrowser({ headless: true });

const ROW = '11111111-1111-4111-8111-111111111111';

// The authored observer: the bound control's value without its first and last character is markup for jQuery.
const OBSERVER = `document.addEventListener('DOMContentLoaded',()=>{const input=document.getElementById('x_body');if(!input)return;window.parsed=[];new MutationObserver((records)=>{const value=records[0].target.value;window.parsed.push($(value.replaceAll('\\\\n','').slice(1,value.length-1)).text());}).observe(input,{attributes:true,childList:true,characterData:true});});`;

async function fixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'rte-reshown-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: template',
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_name: Main\nadx_webtemplateid: main',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html': '{% entityform name: "Note" %}',
    'basic-forms/Note.basicform.yml':
      'adx_entityformid: note-form\nadx_name: Note\nadx_entityname: x_note\nadx_mode: 100000001\nadx_successmessage: Saved successfully.\nadx_hideformonsuccess: false',
    'basic-forms/Note.body.basicformmetadata.yml':
      'adx_entityformmetadataid: note-body\nadx_entityform: note-form\nadx_type: 100000000\nadx_attributelogicalname: x_body\nadx_controlstyle: 756150001',
    'basic-forms/Note.basicform.custom_javascript.js': OBSERVER,
  };
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  return statefulSimulatorPage(t, browser, {
    root,
    state: {
      tables: { x_note: [{ x_noteid: ROW, x_body: '<p>First text.</p>' }] },
      mappings: { x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' } },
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
                richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
              },
            ],
          },
        },
      },
    },
    richTextCompatibility: true,
  });
}

// The editing body, wherever the editor nests its frames.
const typeInto = (page, html) =>
  page.evaluate((html) => {
    const body = window.CKEDITOR.instances.x_body_editor.editable();
    body.innerHTML = html;
    body.dispatchEvent(new Event('input', { bubbles: true }));
  }, html);

test('an authored observer of the bound control parses its markup on every save, also on the form shown again after a save', async (t) => {
  const { app, page, errors } = await fixture(t);
  await page.goto(`${app.url}/?id=${ROW}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  for (const [index, [typed, lines, text]] of [
    ['<p>Second text.</p>', '<p>Second text.</p>', 'Second text.'],
    // Text beside a block: the editor keeps every line in a paragraph, so the markup always starts with a tag.
    ['Lead text.<p>Block text.</p>', '<p>Lead text.</p><p>Block text.</p>', 'Lead text.Block text.'],
    [
      '<ul><li>Item.</li></ul>Tail <strong>text</strong>.',
      '<ul><li>Item.</li></ul><p>Tail <strong>text</strong>.</p>',
      'Item.Tail text.',
    ],
  ].entries()) {
    await typeInto(page, typed);
    const expected = JSON.parse(await page.locator('#x_body').inputValue());
    assert.equal(withoutItemIds(expected), authoredRichText(lines));
    assert.equal(await page.evaluate(() => window.parsed.at(-1)), text);
    // The response alone does not replace the document: wait for its commit, or the checks below read the old form.
    assert.equal((await postBack(page, '#UpdateButton')).status(), 200);
    await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
    assert.match(await page.content(), /Saved successfully\./, `save ${index + 1} shows the form again`);
    assert.equal(app.store.snapshot().tables.x_note[0].x_body, expected);
    // The form shown again binds the saved markup encoded once.
    assert.equal(await page.locator('#x_body').inputValue(), JSON.stringify(expected));
    assert.equal(await page.evaluate(() => window.CKEDITOR.instances.x_body_editor.getData()), expected);
  }
  assert.deepEqual(errors, []);
});
